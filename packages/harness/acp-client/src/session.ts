/** One ACP session per process. Ignore replay notifications until a new prompt begins. */
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import type { ContentBlock, NewSessionRequest, SessionOptionsResponse } from '@agentclientprotocol/sdk/unstable'
import type { HarnessApprovalDecision, HarnessCommand, HarnessModelSelection, HarnessSession,
  HarnessSessionCreate, HarnessSessionResume, HarnessSessionState, HarnessTurnInput } from '@deepseek-ai/dsh-harness-interface'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { Connection, failure, unsupported } from './connection.ts'
import { Controls } from './options.ts'
import { Turn } from './turn.ts'

function setup(peer: Connection, input: HarnessSessionCreate | HarnessSessionResume): NewSessionRequest {
  const mcpServers = Object.entries(input.mcpServers ?? {}).map(([name, server]) => ({
    name, command: server.command, args: [...server.args ?? []],
    env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
  }))
  const params: NewSessionRequest = { cwd: peer.launch.cwd, mcpServers }
  const text = input.instructionsAppend
  if (!text) return params
  if (peer.caps?.systemPrompt) {
    params.systemPrompt = { mode: 'append', content: [{ type: 'text', text }] }
  } else {
    if (!peer.canAppend) throw unsupported('system prompt append')
    params._meta = { antigravity: { systemPrompt: { append: text } } }
  }
  return params
}

async function content(peer: Connection, input: HarnessTurnInput, signal: AbortSignal) {
  const blocks: ContentBlock[] = [{ type: 'text', text: input.text }]
  const caps = peer.init.agentCapabilities?.promptCapabilities
  for (const file of input.attachments ?? []) {
    if (file.kind === 'image' && !caps?.image) throw unsupported('image input')
    if (file.kind === 'file' && !caps?.embeddedContext) throw unsupported('embedded files')
    const bytes = file.data ?? (file.path ? await readFile(file.path, { signal }) : undefined)
    if (!bytes) throw unsupported('attachments without data')
    const data = Buffer.from(bytes).toString('base64')
    if (file.kind === 'image') {
      if (!file.mediaType) throw unsupported('images without a media type')
      blocks.push({ type: 'image', data, mimeType: file.mediaType })
    } else {
      const uri = file.path ? pathToFileURL(file.path).href : 'attachment:///' + encodeURIComponent(file.name ?? 'file')
      const mimeType = file.mediaType ?? 'application/octet-stream'
      blocks.push({ type: 'resource', resource: { uri, mimeType, blob: data } })
    }
  }
  return blocks
}

/** Reject missing identifiers rather than implicitly creating replacement sessions.
 * @param state - Mesh binding.
 * @returns the stored agent identifier.
 */
export function storedId(state: HarnessSessionState): string {
  if (!state.driverSessionId?.trim()) throw new HarnessError('Missing ACP session identifier.', 'ACP_SESSION_ID')
  return state.driverSessionId
}

/** A live connection may have one unsettled prompt at a time. */
export class Session implements HarnessSession {
  private readonly controls: Controls
  private mode: string | undefined
  private modeQueue: Promise<void> = Promise.resolve()
  private modeRevision = 0
  private commands?: HarnessCommand[]
  private running: Promise<void> | undefined
  private closed = false
  private readonly settledTools = new Set<string>()

  private constructor(private readonly peer: Connection, readonly sessionId: string,
    private readonly input: HarnessSessionCreate | HarnessSessionResume, options: SessionOptionsResponse,
    private readonly invalidated: () => boolean) {
    this.controls = new Controls(peer, sessionId, options)
  }

  /** Bind one process to a new or saved session and apply the selected controls.
   * @param peer - Initialized ACP process.
   * @param input - Workspace, session identity and launch settings.
   * @param invalidated - Whether the user replaced this adapter configuration.
   * @returns An idle session ready to accept prompts.
   */
  static async open(
    peer: Connection, input: HarnessSessionCreate | HarnessSessionResume, invalidated: () => boolean,
  ): Promise<Session> {
    const request = setup(peer, input)
    const resume = 'state' in input ? input.state : undefined
    let sessionId: string
    let options: SessionOptionsResponse
    const commands = new Map<string, HarnessCommand[]>()
    peer.onUpdate = (event) => {
      const update = event.update
      if (update.sessionUpdate === 'available_commands_update') {
        commands.set(event.sessionId, update.availableCommands.map(({ name, description }) => ({ name, description })))
      }
    }
    if (resume) {
      sessionId = storedId(resume)
      const params = { ...request, sessionId }
      if (peer.caps?.resume) options = await peer.request('session/resume', params, input.signal)
      else if (peer.init.agentCapabilities?.loadSession) options = await peer.request('session/load', params, input.signal)
      else throw unsupported('session resume')
      if ('sessionId' in options && options.sessionId !== sessionId) throw unsupported('resuming the original session identifier')
    } else {
      const result = await peer.request('session/new', request, input.signal)
      sessionId = storedId({ cwd: request.cwd, driverSessionId: result.sessionId })
      options = result
    }
    const session = new Session(peer, sessionId, input, options, invalidated)
    const initialCommands = commands.get(sessionId)
    if (initialCommands) session.commands = initialCommands
    peer.onUpdate = (event) => {
      if (event.sessionId !== sessionId) return
      const update = event.update
      if (update.sessionUpdate === 'available_commands_update') {
        session.commands = update.availableCommands.map(({ name, description }) => ({ name, description }))
        peer.turn?.emit({ type: 'commands', commands: session.commands })
      } else if (update.sessionUpdate === 'config_option_update') {
        session.controls.update(update.configOptions)
      } else {
        if (update.sessionUpdate === 'current_mode_update') session.controls.modeChanged(update.currentModeId)
        peer.turn?.update(update)
      }
    }
    const mode = input.permissionMode ?? resume?.permissionMode ?? peer.launch.adapter.defaultMode
    const configured = peer.launch.config.defaultModel
    const selection = input.model ?? resume?.model ?? (configured ? { model: configured } : undefined)
    if (selection) await session.controls.model(selection, input.signal)
    await session.controls.mode(mode, input.signal)
    session.mode = mode
    input.signal?.throwIfAborted()
    return session
  }

  get resumable() { return this.peer.canResume }
  get disconnected() { return this.closed || this.peer.rpc.signal.aborted || this.peer.needsLogin || this.invalidated() }

  get state(): HarnessSessionState {
    const model = this.controls.selection
    const metadata = 'state' in this.input ? this.input.state.metadata : this.input.metadata
    return { driverSessionId: this.sessionId, cwd: this.peer.launch.cwd, ...(model ? { model } : {}),
      ...(this.mode ? { permissionMode: this.mode } : {}), ...(metadata ? { metadata } : {}) }
  }

  private available() {
    if (this.peer.needsLogin) throw new HarnessError('ACP sign-in required.', 'ACP_AUTH_REQUIRED')
    if (this.disconnected) throw new HarnessError('Resume the closed ACP session.', 'ACP_DISCONNECTED')
  }

  private idle() {
    this.available()
    if (this.running) throw new HarnessError('An ACP prompt is already active.', 'ACP_BUSY')
  }

  /** Apply a mode change after previously queued changes complete. */
  private applyMode(mode: string, signal?: AbortSignal): Promise<void> {
    const run = this.modeQueue.then(() => this.controls.mode(mode, signal))
    this.modeQueue = run.catch(() => undefined)
    return run
  }

  async selectModel(selection: HarnessModelSelection) {
    this.idle()
    await this.controls.model(selection)
  }

  async setPermissionMode(mode: string) {
    this.available()
    if (this.mode === 'yolo' && mode !== this.mode) throw unsupported('live Antigravity sandbox changes')
    const previous = this.mode
    const revision = ++this.modeRevision
    this.mode = mode
    try {
      await this.applyMode(mode)
    } catch (cause) {
      if (this.modeRevision === revision) this.mode = previous
      throw cause
    }
  }

  approvalSignal(requestId: string) {
    return this.peer.turn?.pendingSignal(requestId) ?? AbortSignal.abort()
  }

  approve(decision: HarnessApprovalDecision) {
    if (!this.peer.turn) throw new HarnessError('No pending ACP prompt.', 'ACP_REQUEST_EXPIRED')
    this.peer.turn.approve(decision)
    return Promise.resolve()
  }

  async *send(input: HarnessTurnInput) {
    this.idle()
    input.signal?.throwIfAborted()
    const turn = this.peer.turn = new Turn(
      this.sessionId, input.turnId, this.input.mcpServers, this.peer.launch.adapter.id, this.settledTools,
    )
    const abort = () => { turn.cancel.abort() }
    input.signal?.addEventListener('abort', abort, { once: true })
    const running = this.running = this.prompt(turn, input)
    try {
      yield* turn.stream()
    } finally {
      input.signal?.removeEventListener('abort', abort)
      turn.cancel.abort()
      await running
      this.peer.turn = undefined
      this.running = undefined
    }
  }

  private async prompt(turn: Turn, input: HarnessTurnInput) {
    const { turnId } = input
    const { signal } = turn.cancel
    let timer: NodeJS.Timeout | undefined
    const cancel = () => {
      timer = setTimeout(() => { this.peer.rpc.close() }, this.peer.launch.limits.closeTimeoutMs)
      void this.peer.rpc.agent.notify('session/cancel', { sessionId: this.sessionId })
        .catch(() => { this.peer.rpc.close() })
    }
    turn.emit({ type: 'turn/started', turnId })
    if (this.commands) turn.emit({ type: 'commands', commands: this.commands })
    try {
      if (this.mode) await this.applyMode(this.mode, signal)
      const prompt = await content(this.peer, input, signal)
      signal.throwIfAborted()
      signal.addEventListener('abort', cancel, { once: true })
      const result = await this.peer.rpc.agent.request('session/prompt', { sessionId: this.sessionId, prompt })
      turn.report(result)
      if (!signal.aborted && result.stopReason === 'end_turn' && !turn.error) {
        turn.finalizeEndTurn()
      }
      if (signal.aborted || result.stopReason === 'cancelled') {
        turn.emit({ type: 'turn/ended', turnId, reason: 'interrupted' })
      } else if (turn.error || turn.incomplete || result.stopReason !== 'end_turn') {
        turn.emit({ type: 'turn/ended', turnId, reason: 'error', error: turn.error ?? turn.incomplete ?? 'ACP stopped: ' + result.stopReason })
      } else {
        turn.emit({ type: 'turn/ended', turnId, reason: 'completed' })
      }
    } catch (cause) {
      if (signal.aborted) turn.emit({ type: 'turn/ended', turnId, reason: 'interrupted' })
      else {
        const error = failure(cause, 'session/prompt', this.peer.launch.adapter.displayName)
        turn.emit({ type: 'error', code: error.code, message: error.message })
        turn.emit({ type: 'turn/ended', turnId, reason: 'error', error: error.message })
      }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      turn.finish()
      if (this.peer.rpc.signal.aborted) await this.peer.close()
    }
  }

  async interrupt() {
    this.peer.turn?.cancel.abort()
    await this.running
  }

  async close() {
    this.closed = true
    await this.interrupt()
    await this.peer.close(this.sessionId)
  }
}
