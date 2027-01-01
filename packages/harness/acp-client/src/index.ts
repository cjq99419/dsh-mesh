/** Mesh external driver shared by the three ACP stdio adapters. */
import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { HarnessDiagnostics, HarnessDriver, HarnessDriverConfig, HarnessExchange, HarnessHistoryEntry,
  HarnessSessionCreate, HarnessSessionResume, HarnessSessionState } from '@deepseek-ai/dsh-harness-interface'
import { Connection, failure, unsupported, type Adapter, type AcpLimits } from './connection.ts'
import { catalog, modes } from './options.ts'
import { Session, storedId } from './session.ts'

export type { AcpLimits } from './connection.ts'

/** Override the ACP executable or timeouts for one driver. */
export interface AcpDriverOptions extends Partial<AcpLimits> {
  readonly executable?: string
}

/** Client-side operations supported by Mesh. Each new process negotiates server support. */
export class AcpDriver implements HarnessDriver {
  readonly capabilities = {
    prompt: true, tools: true, approvals: true, permissions: true, models: true, commands: true, skills: false,
    title: true, reasoning: true, usage: true, resume: true, partialMessages: true, mcp: true, subagents: false,
  }
  private config: HarnessDriverConfig = {}

  private readonly limits: AcpLimits
  private knownModes: ReturnType<typeof modes> = []

  constructor(private readonly adapter: Adapter, private readonly optionsOverride: AcpDriverOptions = {}) {
    this.limits = {
      requestTimeoutMs: optionsOverride.requestTimeoutMs ?? 30_000,
      closeTimeoutMs: optionsOverride.closeTimeoutMs ?? 1_500,
    }
    this.configure({})
  }

  get id() { return this.adapter.id }
  get displayName() { return this.adapter.displayName }

  configure(config: HarnessDriverConfig) {
    this.knownModes = []
    this.config = this.optionsOverride.executable && !config.executablePath
      ? { ...config, executablePath: this.optionsOverride.executable } : config
  }

  permissionModes() { return this.knownModes }

  private connect(cwd: string, input?: HarnessSessionCreate | HarnessSessionResume) {
    if (!isAbsolute(cwd)) throw new HarnessError('ACP requires an absolute workspace path.', 'ACP_WORKSPACE')
    if (!existsSync(cwd)) throw new HarnessError('ACP workspace directory does not exist.', 'ACP_WORKSPACE')
    return new Connection({ adapter: this.adapter, config: this.config, cwd, env: input?.env, limits: this.limits,
      mode: input?.permissionMode ?? (input && 'state' in input ? input.state.permissionMode : undefined) })
  }

  private async use<T>(
    cwd: string, signal: AbortSignal | undefined,
    job: (peer: Connection, authenticated: boolean) => Promise<T>,
    { sessionIndex = false } = {},
  ) {
    signal?.throwIfAborted()
    if (!isAbsolute(cwd)) throw new HarnessError('ACP requires an absolute workspace path.', 'ACP_WORKSPACE')
    const launchCwd = existsSync(cwd) ? cwd : process.cwd()
    const peer = this.connect(launchCwd)
    try {
      const authenticated = await peer.initialize(signal, sessionIndex)
      return await job(peer, authenticated)
    } finally {
      await peer.close()
    }
  }

  private async options(peer: Connection, signal?: AbortSignal) {
    const cwd = peer.launch.cwd
    const result = peer.caps?.options
      ? await peer.request('session/options', { cwd }, signal)
      : await peer.request('session/new', { cwd, mcpServers: [] }, signal)
    if ('sessionId' in result && typeof result.sessionId === 'string') await peer.close(result.sessionId)
    if (peer.launch.config === this.config) this.knownModes = modes(result)
    return result
  }

  async diagnose(signal?: AbortSignal): Promise<HarnessDiagnostics> {
    try {
      return await this.use(process.cwd(), signal, async (peer, authenticated): Promise<HarnessDiagnostics> => {
        const options = await this.options(peer, signal)
        const controls = options.configOptions?.filter(option => option.type === 'select').map(option => option.category ?? option.id) ?? []
        const missing = [
          !authenticated && 'confirmed auth status',
          !peer.canResume && 'resume', !peer.canAppend && 'Mesh instructions',
          !controls.includes('model') && 'models', !controls.includes('thought_level') && 'reasoning',
          !modes(options).length && 'modes',
          !peer.caps?.list && 'list', !peer.caps?.fork && 'fork', !peer.archiveProtocol && 'archive',
          !peer.init.agentCapabilities?.promptCapabilities?.image && 'image',
          !peer.init.agentCapabilities?.promptCapabilities?.embeddedContext && 'files',
        ].filter(Boolean)
        const detail = missing.length ? ' · unavailable: ' + missing.join(', ') : ''
        return {
          status: 'ready', executablePath: peer.executable,
          ...(authenticated ? { authenticated } : {}),
          ...(peer.init.agentInfo ? { version: peer.init.agentInfo.version } : {}),
          detail: 'ACP v' + String(peer.init.protocolVersion) + detail,
        }
      }, { sessionIndex: true })
    } catch (cause) {
      signal?.throwIfAborted()
      const error = failure(cause, 'initialize', this.adapter.displayName)
      if (error.code === 'ACP_AUTH_REQUIRED') return {
        status: 'needs-auth', authenticated: false, detail: error.message,
        commandHint: this.adapter.login, hint: 'Sign in or configure an API key, then recheck.',
      }
      return { status: error.code === 'ACP_MISSING' ? 'missing' : 'error', detail: error.message,
        hint: 'Check the ACP executable path and account settings.' }
    }
  }

  async models(signal?: AbortSignal) {
    return this.use(process.cwd(), signal, async peer =>
      catalog(await this.options(peer, signal), peer.launch.config.defaultModel))
  }

  create(input: HarnessSessionCreate) {
    return this.open(input.cwd, input)
  }

  async resume(input: HarnessSessionResume) {
    storedId(input.state)
    return this.open(input.state.cwd, input)
  }

  private async open(cwd: string, input: HarnessSessionCreate | HarnessSessionResume) {
    input.signal?.throwIfAborted()
    const peer = this.connect(cwd, input)
    try {
      await peer.initialize(input.signal)
      return await Session.open(peer, input, () => peer.launch.config !== this.config)
    } catch (cause) {
      await peer.close()
      input.signal?.throwIfAborted()
      throw failure(cause, 'open', this.adapter.displayName)
    }
  }

  async fork(state: HarnessSessionState, signal?: AbortSignal): Promise<HarnessSessionState> {
    const sessionId = storedId(state)
    return this.use(state.cwd, signal, async (peer) => {
      if (!peer.caps?.fork || !peer.canResume) throw unsupported('resumable fork')
      const fork = await peer.request('session/fork', { sessionId, cwd: state.cwd, mcpServers: [] }, signal)
      if (!fork.sessionId.trim() || fork.sessionId === sessionId) {
        throw new HarnessError('ACP fork returned no independent session.', 'ACP_SESSION_ID')
      }
      await peer.close(fork.sessionId)
      return { ...state, driverSessionId: fork.sessionId }
    })
  }

  async setArchived(state: HarnessSessionState, archived: boolean, signal?: AbortSignal) {
    const sessionId = storedId(state)
    await this.use(state.cwd, signal, async (peer) => {
      const protocol = peer.archiveProtocol
      if (!protocol) throw unsupported('external archive')
      if (protocol === 'air') {
        return peer.extension(archived ? '_session/archive' : '_session/unarchive', { sessionId }, signal)
      }
      await peer.request(archived ? 'session/archive' : 'session/unarchive', { sessionId }, signal)
    }, { sessionIndex: true })
  }

  async listSessions(signal?: AbortSignal) {
    return this.use(process.cwd(), signal, async (peer) => {
      if (!peer.caps?.list || !peer.caps.fork || !peer.canResume
        || (!peer.canRead && !peer.init.agentCapabilities?.loadSession)) throw unsupported('list, read and resumable fork')
      const entries: HarnessHistoryEntry[] = []
      const seen = new Set<string>()
      let cursor: string | null | undefined
      do {
        const page = await peer.request('session/list', cursor ? { cursor } : {}, signal)
        for (const item of page.sessions) {
          if (!item.sessionId || item.archived || !isAbsolute(item.cwd)) continue
          const time = Date.parse(item.updatedAt ?? '')
          entries.push({ id: item.sessionId, cwd: item.cwd, ...(item.title ? { title: item.title } : {}),
            ...(Number.isFinite(time) ? { updatedAt: time } : {}) })
        }
        cursor = page.nextCursor
        if (cursor && seen.has(cursor)) throw new HarnessError('Repeated ACP history cursor.', 'ACP_HISTORY')
        if (cursor) seen.add(cursor)
      } while (cursor)
      return entries
    })
  }

  async readHistory(state: HarnessSessionState, signal?: AbortSignal) {
    const sessionId = storedId(state)
    return this.use(state.cwd, signal, async (peer) => {
      const turns: HarnessExchange[] = []
      let user = ''
      let assistant = ''
      const flush = () => {
        if (user.trim() && assistant.trim()) turns.push({ user, assistant })
        user = assistant = ''
      }
      peer.onUpdate = (event) => {
        if (event.sessionId !== sessionId) return
        const { update } = event
        if (update.sessionUpdate === 'user_message_chunk' && update.content.type === 'text') {
          if (assistant) flush()
          user += update.content.text
        } else if (user && update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
          assistant += update.content.text
        }
      }
      if (peer.canRead) {
        await peer.extension('_session/read', { sessionId, cwd: state.cwd }, signal)
      } else {
        if (!peer.init.agentCapabilities?.loadSession) throw unsupported('history replay')
        await peer.request('session/load', { sessionId, cwd: state.cwd, mcpServers: [] }, signal)
        await peer.close(sessionId)
      }
      flush()
      return turns
    })
  }
}
