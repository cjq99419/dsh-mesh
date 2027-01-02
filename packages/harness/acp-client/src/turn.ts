/** ACP notifications and interactive requests belonging to one live prompt. */
import { randomUUID } from 'node:crypto'
import type { CreateElicitationRequest, CreateElicitationResponse, RequestPermissionRequest,
  RequestPermissionResponse, SessionUpdate, ToolCallUpdate, Usage } from '@agentclientprotocol/sdk/unstable'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { HARNESS_PROTOCOL_VERSION, type HarnessApprovalRequest, type HarnessApprovalDecision,
  type HarnessEvent, type HarnessMcpServerConfig } from '@deepseek-ai/dsh-harness-interface'
import { air, fields, mcpServer, promptUsage, sessionFailure } from './extensions.ts'
import { form } from './questions.ts'

type EventData<T> = T extends HarnessEvent ? Omit<T, 'protocolVersion' | 'time'> : never

function output(call: ToolCallUpdate) {
  const text = call.content?.map((part) => {
    if (part.type === 'content' && part.content.type === 'text') return part.content.text
    return JSON.stringify(part)
  }).join('\n')
  if (text) return text
  if (typeof call.rawOutput === 'string') return call.rawOutput
  return call.rawOutput === undefined ? '' : JSON.stringify(call.rawOutput)
}

const MAX_SETTLED_TOOLS = 2000

function mergeCall(prev: ToolCallUpdate | undefined, update: ToolCallUpdate): ToolCallUpdate {
  if (!prev) return update
  return {
    ...prev,
    toolCallId: update.toolCallId,
    ...(update.kind != null ? { kind: update.kind } : {}),
    ...(update.status != null ? { status: update.status } : {}),
    ...(update.title != null ? { title: update.title } : {}),
    ...(update.name != null ? { name: update.name } : {}),
    ...(update.content != null ? { content: update.content } : {}),
    ...(update.locations != null ? { locations: update.locations } : {}),
    ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
    ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
    ...(update._meta != null ? { _meta: prev._meta ? { ...prev._meta, ...update._meta } : update._meta } : {}),
  }
}

function isBackgroundCall(call: ToolCallUpdate): boolean {
  const input = fields(call.rawInput)
  if (input.run_in_background === true || input.IsDaemon === true || input.isDaemon === true || input.background === true) {
    return true
  }
  return fields(air(call._meta).asyncTasks).backgrounded === true
}

/** Only this prompt may answer its requests. Leaving the iterator cancels every waiter. */
export class Turn {
  /** Signals prompt interruption and withdrawal of pending questions. */
  readonly cancel = new AbortController()
  private pending = new Map<string, { resolve: (answer?: HarnessApprovalDecision) => void; nonBlocking: boolean }>()
  private lifetimes = new Map<string, AbortController>()
  private announced = new Set<string>()
  private calls = new Map<string, ToolCallUpdate>()
  private results = new Set<string>()
  private unrecognizedStatus = new Set<string>()
  private events: HarnessEvent[] = []
  private wake = Promise.withResolvers<void>()
  private finished = false
  /** Failure reported by the agent before its prompt response. */
  error?: string
  private usage?: Usage

  constructor(
    readonly sessionId: string,
    readonly turnId: string,
    private readonly servers?: Readonly<Record<string, HarnessMcpServerConfig>>,
    private readonly adapterId?: string,
    private readonly settledTools: Set<string> = new Set(),
  ) {}

  private markSettled(callId: string): void {
    this.results.add(callId)
    this.unrecognizedStatus.delete(callId)
    this.settledTools.delete(callId)
    this.settledTools.add(callId)
    if (this.settledTools.size > MAX_SETTLED_TOOLS) {
      const oldest = this.settledTools.values().next().value
      if (oldest !== undefined) this.settledTools.delete(oldest)
    }
  }

  /** Queue one normalized event while the prompt is open.
   * @param event - Event without the shared envelope.
   */
  emit(event: EventData<HarnessEvent>): void {
    if (this.finished) return
    this.events.push({ ...event, protocolVersion: HARNESS_PROTOCOL_VERSION, time: Date.now() })
    this.wake.resolve()
  }

  /** Withdraw pending requests and end the stream after buffered events drain. */
  finish(): void {
    this.finished = true
    for (const lifetime of this.lifetimes.values()) lifetime.abort('turn-ended')
    this.lifetimes.clear()
    for (const entry of this.pending.values()) entry.resolve()
    this.pending.clear()
    this.wake.resolve()
  }

  /** Consume events in arrival order.
   * @returns Events until the prompt settles.
   */
  async *stream(): AsyncGenerator<HarnessEvent> {
    while (!this.finished || this.events.length) {
      if (!this.events.length) await this.wake.promise
      this.wake = Promise.withResolvers<void>()
      const batch = this.events
      this.events = []
      yield* batch
    }
  }

  /** Track the lifetime of an interactive request.
   * @param id - Request identifier.
   * @returns A withdrawal signal while the request is pending.
   */
  pendingSignal(id: string): AbortSignal | undefined { return this.lifetimes.get(id)?.signal }

  /** Settle announced calls that legitimately finish without a v1 terminal status at `end_turn`. */
  finalizeEndTurn(): void {
    const turnId = this.turnId
    for (const callId of this.announced) {
      if (this.results.has(callId)) continue
      const call = this.calls.get(callId)
      if (!call) continue
      if (isBackgroundCall(call)) {
        this.markSettled(callId)
        this.emit({ type: 'tool/result', turnId, callId, content: output(call) || 'Running in background.', isError: false })
      } else if (call.rawOutput !== undefined) {
        this.markSettled(callId)
        this.emit({ type: 'tool/result', turnId, callId, content: output(call), isError: false })
      } else if (fields(call._meta).terminal_exit != null) {
        const exitCode = fields(fields(call._meta).terminal_exit).exit_code
        this.markSettled(callId)
        this.emit({ type: 'tool/result', turnId, callId, content: output(call), isError: typeof exitCode === 'number' && exitCode !== 0 })
      } else if (this.unrecognizedStatus.has(callId)) {
        this.markSettled(callId)
        this.emit({ type: 'tool/result', turnId, callId, content: output(call) || 'Tool call did not complete.', isError: true })
      }
    }
  }

  /** Failure detail when a prompt returns with unresolved work. */
  get incomplete(): string | undefined {
    for (const entry of this.pending.values()) {
      if (!entry.nonBlocking) return 'ACP ended while an approval was pending.'
    }
    const missing: string[] = []
    for (const callId of this.announced) {
      if (this.results.has(callId)) continue
      const call = this.calls.get(callId)
      missing.push(call?.name || call?.title || call?.kind || callId)
    }
    if (missing.length > 0) {
      return `ACP ended before all tools reported results (${missing.join(', ')}).`
    }
  }

  /** Resolve one pending request exactly once.
   * @param decision - Answer and matching request identifier.
   */
  approve(decision: HarnessApprovalDecision): void {
    const entry = this.pending.get(decision.requestId)
    if (!entry) throw new HarnessError('This ACP request is no longer pending.', 'ACP_REQUEST_EXPIRED')
    entry.resolve(decision)
    this.emit({ type: 'approval/resolved', requestId: decision.requestId, optionId: decision.optionId })
  }

  private async ask(request: Omit<HarnessApprovalRequest, 'type' | 'protocolVersion' | 'time' | 'requestId' | 'turnId'>, signal: AbortSignal) {
    const requestId = randomUUID()
    const waiter = Promise.withResolvers<HarnessApprovalDecision | undefined>()
    const stop = AbortSignal.any([this.cancel.signal, signal])
    if (stop.aborted || this.finished) return
    const lifetime = new AbortController()
    this.lifetimes.set(requestId, lifetime)
    const onAbort = () => {
      this.pending.delete(requestId)
      this.lifetimes.delete(requestId)
      lifetime.abort('withdrawn')
      waiter.resolve(undefined)
    }
    stop.addEventListener('abort', onAbort, { once: true })
    this.pending.set(requestId, {
      nonBlocking: request.nonBlocking === true,
      resolve: (decision) => {
        this.pending.delete(requestId)
        waiter.resolve(decision)
      },
    })
    try {
      this.emit({ type: 'approval-request', requestId, turnId: this.turnId, ...request })
      const decision = await waiter.promise
      if (decision && request.options.some(o => o.id === decision.optionId)) return decision
    } finally {
      this.lifetimes.delete(requestId)
      stop.removeEventListener('abort', onAbort)
      this.pending.delete(requestId)
    }
  }

  /** Present a supported ACP form to the user.
   * @param request - Form fields and session identity.
   * @param signal - Withdrawal by the server.
   * @returns Accepted fields, decline or cancellation.
   */
  async question(request: CreateElicitationRequest, signal: AbortSignal): Promise<CreateElicitationResponse> {
    if (!('sessionId' in request) || request.sessionId !== this.sessionId) return { action: 'cancel' }
    const mapped = form(request, this.adapterId)
    if (!mapped) {
      this.error = 'Unsupported ACP question format. Use an adapter with text or choice forms.'
      return { action: 'decline' }
    }
    const toolCallId = 'toolCallId' in request && typeof request.toolCallId === 'string' && request.toolCallId !== ''
      ? request.toolCallId
      : undefined
    const nonBlocking = fields(fields(request._meta).codex).delivery === 'async'
    return mapped.answer(await this.ask({
      name: 'AskUserQuestion',
      ...(toolCallId === undefined ? {} : { callId: toolCallId }),
      ...(nonBlocking ? { nonBlocking: true } : {}),
      input: { questions: mapped.questions },
      options: [{ id: 'submit', label: 'Submit', kind: 'allow' }, { id: 'decline', label: 'Decline', kind: 'deny' }],
    }, signal))
  }

  /** Request a tool-call permission decision from the user.
   * @param request - Options offered by this server.
   * @param signal - Withdrawal by the server.
   * @returns An offered option or cancellation.
   */
  async permission(request: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    const cancelled = { outcome: { outcome: 'cancelled' } } as const
    if (request.sessionId !== this.sessionId || signal.aborted || this.cancel.signal.aborted) return cancelled
    const call = mergeCall(this.calls.get(request.toolCall.toolCallId), request.toolCall)
    const { options } = request
    const name = call.name || call.title || call.kind || 'Tool'
    const allowOnce = options.find(o => o.kind === 'allow_once')
    const allowAlways = options.find(o => o.kind === 'allow_always')
    const allow = allowOnce ?? allowAlways
    const deny = options.find(o => o.kind === 'reject_once') ?? options.find(o => o.kind === 'reject_always')
    if (!allow || name === 'AskUserQuestion') {
      this.error = name === 'AskUserQuestion' ? 'ACP questions require elicitation/create.' : 'ACP did not offer a one-time approval.'
      return cancelled
    }
    const server = mcpServer(call, request._meta)
    if (server !== undefined && this.servers?.[server]?.autoApprove) {
      return { outcome: { outcome: 'selected', optionId: allow.optionId } }
    }
    const promptOptions: HarnessApprovalRequest['options'] = [
      { id: allow.optionId, label: allow.name, kind: allow.kind === 'allow_always' ? 'allow-always' : 'allow' },
      ...(allowAlways && allowAlways.optionId !== allow.optionId
        ? [{ id: allowAlways.optionId, label: allowAlways.name, kind: 'allow-always' as const }]
        : []),
      { id: deny?.optionId ?? 'cancel-' + randomUUID(), label: deny?.name ?? 'Cancel', kind: 'deny' },
    ]
    const decision = await this.ask({
      name, callId: call.toolCallId, input: call.rawInput,
      ...(call.title ? { description: call.title } : {}),
      options: promptOptions,
    }, signal)
    if (!decision || !options.some(option => option.optionId === decision.optionId)) return cancelled
    return { outcome: { outcome: 'selected', optionId: decision.optionId } }
  }

  /** Prefer the sum of individual model calls to the optional prompt summary.
   * @param response - ACP prompt response or metadata, including provider errors.
   */
  report(response: unknown): void {
    const top = fields(response)
    const hasEnvelope = '_meta' in top || 'stopReason' in top || 'usage' in top
    const failure = sessionFailure(hasEnvelope ? top._meta : response)
    if (failure) this.error = failure
    const usage = this.usage ?? promptUsage(response)
    if (!usage) return
    this.emit({
      type: 'usage', totalTokens: usage.totalTokens,
      ...(usage.inputTokens == null ? {} : { inputTokens: usage.inputTokens }),
      ...(usage.outputTokens == null ? {} : { outputTokens: usage.outputTokens }),
      ...(usage.cachedReadTokens == null ? {} : { cacheReadTokens: usage.cachedReadTokens }),
      ...(usage.cachedWriteTokens == null ? {} : { cacheWriteTokens: usage.cachedWriteTokens }),
    })
  }

  /** Translate incremental tool and message updates for this session.
   * @param update - Live ACP notification.
   */
  update(update: SessionUpdate): void {
    const turnId = this.turnId
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
        if (update.content.type === 'text') {
          this.emit({ type: 'message/delta', turnId, messageId: update.messageId ?? turnId,
            block: update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning', delta: update.content.text })
        }
        break
      case 'tool_call':
      case 'tool_call_update': {
        const callId = update.toolCallId
        if (this.results.has(callId)) return
        const rawUpdate = fields(update)
        if (update.sessionUpdate === 'tool_call_update' && !this.calls.has(callId)) {
          if (this.settledTools.has(callId)) return
          if (!('status' in rawUpdate) && update.rawInput === undefined && update.rawOutput === undefined && update.content == null) {
            return
          }
        }
        const call = mergeCall(this.calls.get(callId), update)
        this.calls.set(callId, call)
        if ('status' in rawUpdate) {
          if (rawUpdate.status === undefined) this.unrecognizedStatus.add(callId)
          else if (rawUpdate.status !== null) this.unrecognizedStatus.delete(callId)
        }
        const terminal = call.status === 'completed' || call.status === 'failed'
        if (!this.announced.has(callId) && (call.rawInput != null || terminal)) {
          this.announced.add(callId)
          this.emit({ type: 'tool/call', turnId, callId,
            name: call.name || call.title || call.kind || 'Tool', input: call.rawInput ?? {} })
        }
        if (terminal) {
          this.markSettled(callId)
          this.emit({ type: 'tool/result', turnId, callId, content: output(call), isError: call.status === 'failed' })
        }
        break
      }
      case 'token_usage': {
        const previous = this.usage
        const next = update.usage
        const sum = (a?: number | null, b?: number | null) => a == null || b == null ? null : a + b
        this.usage = previous ? {
          totalTokens: previous.totalTokens + next.totalTokens,
          inputTokens: sum(previous.inputTokens, next.inputTokens),
          outputTokens: sum(previous.outputTokens, next.outputTokens),
          cachedReadTokens: sum(previous.cachedReadTokens, next.cachedReadTokens),
          cachedWriteTokens: sum(previous.cachedWriteTokens, next.cachedWriteTokens),
        } : next
        break
      }
      case 'session_info_update': {
        const failure = sessionFailure(update._meta)
        if (failure) this.error = failure
        if (update.title) this.emit({ type: 'title', title: update.title, source: 'acp' })
        break
      }
      case 'current_mode_update':
        this.emit({ type: 'permission/mode', mode: update.currentModeId })
        break
      case 'notice':
        if (update.severity === 'error') this.error = update.title
        break
      default:
        // Other session updates carry no transcript content used by HarnessEvent.
        break
    }
  }
}
