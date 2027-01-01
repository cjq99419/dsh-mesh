/**
 * Independent Agent implementation backed directly by a generic HarnessDriver.
 *
 * Implements `@deepseek-ai/dsh-agent`'s `Agent` contract without delegating to
 * `ReactLoopAgent`, `ctx.llm`, `ctx.tools`, or `ctx.systemPrompt`.
 *
 * @module @deepseek-ai/dsh-harness-runtime/driver-agent
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  Agent,
  AgentCancelCause,
  AgentEventDispatch,
  AgentOptions,
  AgentStatus,
  CancelOptions,
  InboxState,
  InboxTarget,
  ModelSelectionProjectionState,
} from '@deepseek-ai/dsh-agent'
import { AgentModel, agentEvents } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  HarnessApprovalDecision,
  HarnessApprovalRequest,
  HarnessAttachment,
  HarnessDriver,
  HarnessEvent,
  HarnessSession,
  HarnessTurnId,
} from '@deepseek-ai/dsh-harness-interface'
import {
  createAssistantMessage,
  createDeveloperMessage,
  createToolResultMessage,
  createUserMessage,
  HarnessError,
  errorChain,
  type ContentBlock,
  type TextBlock,
  type TokenUsage,
  type ToolCallBlock,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-permission-presets'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import type { Session, SessionEventInput, SessionId, TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { randomUUID } from 'node:crypto'
import { DriverInbox } from './driver-inbox.ts'
import { DriverStreamAttempt } from './driver-stream.ts'
import { MarkdownFileLinkNormalizer } from './file-links.ts'
import {
  buildClaudeAskUserAnswers,
  formatAskUserFollowupText,
  formatHarnessApprovalReason,
  parseClaudeAskUserQuestions,
  permissionModeFor,
} from './permissions.ts'
import type { HarnessSessionStore } from './store.ts'
import type { SessionLaunchContext } from './types.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Instructions appended to the external agent's own system prompt. */
    'harness-instructions': { kind: 'harness-instructions'; form: 'catalog' }
    /**
     * Driver-authored continuation after restarting an external session for a permission change.
     * @persistenceAttribution
     */
    'harness-permission-change': { kind: 'harness-permission-change' }
  }
}

/** Projected state readers provided by {@link DriverAgentFactory}. */
export interface DriverAgentProjections {
  readonly modelSelection: () => ModelSelectionProjectionState
  readonly inbox: () => InboxState
}

type Phase =
  | { kind: 'idle'; lastTurn: number }
  | { kind: 'maintenance'; abort: AbortController; lastTurn: number; wakeRequested: boolean }
  | { kind: 'running'; abort: AbortController; turn: number; step: number; wakeRequested: boolean }

interface PendingToolResult {
  readonly callId: ToolCallId
  readonly content: string
  readonly isError: boolean
}

function abortedCancelCause(signal: AbortSignal): AgentCancelCause | undefined {
  if (!signal.aborted) return undefined
  const raw: unknown = signal.reason
  if (typeof raw !== 'object' || raw === null || !('kind' in raw)) {
    return { kind: 'user' }
  }
  const cause = raw as AgentCancelCause
  switch (cause.kind) {
    case 'user':
    case 'parent':
    case 'disposed':
      return { kind: cause.kind }
    case 'hook':
      return { kind: 'hook', reason: cause.reason }
    default:
      return assertNever(cause)
  }
}

function extractPromptText(messages: readonly UserMessage[]): string {
  const parts: string[] = []
  for (const message of messages) {
    const textBlocks: string[] = []
    for (const block of message.content) {
      if (block.type === 'text' && block.text !== '') {
        textBlocks.push(block.text)
      }
    }
    if (textBlocks.length > 0) parts.push(textBlocks.join('\n'))
  }
  return parts.join('\n\n')
}

function normalizeToolInput(input: unknown): Record<string, unknown> {
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  if (input === undefined) return {}
  return { value: input }
}

/** Independent Agent driven directly by a {@link HarnessDriver}. */
export class DriverAgent implements Agent {
  readonly model: AgentModel
  readonly inbox: DriverInbox
  /** Lifetime of the external session and its host registrations. */
  readonly scope: Scope
  readonly ctx: Context

  private phase: Phase
  private activityDone: Promise<void> = Promise.resolve()
  private readonly dispatch: AgentEventDispatch
  private assistantStreamRevision = 0
  private assistantAttemptCounter = 0
  private driverSession: HarnessSession | undefined
  private driverSessionId: string | undefined
  private activeModelId: string | undefined
  private activeReasoningEffort: string | undefined
  private activePermissionMode: string | undefined
  private readonly nonBlockingApprovals = new Set<AbortController>()
  private readonly nonBlockingTasks = new Set<Promise<void>>()
  private permissionSync: Promise<void> = Promise.resolve()
  private permissionSyncQueued = false

  constructor(
    private readonly hostCtx: Context,
    private readonly driver: HarnessDriver,
    private readonly store: HarnessSessionStore,
    public readonly id: SessionId,
    public readonly options: AgentOptions,
    public readonly session: Session,
    projections: DriverAgentProjections,
    lastTurn: number,
    initialDriverSessionId: string | undefined,
    private readonly lifetimeSignal: AbortSignal,
    private readonly resolveLaunchContext?: (cwd: string) => SessionLaunchContext | undefined,
    scopeParentCtx?: Context,
  ) {
    this.dispatch = agentEvents(hostCtx, this)
    this.scope = createScope(scopeParentCtx ?? hostCtx, this)
    this.ctx = this.scope.ctx
    this.model = new AgentModel(projections.modelSelection, session, options)
    this.inbox = new DriverInbox(projections.inbox, session, this.dispatch)
    this.phase = { kind: 'idle', lastTurn }
    this.driverSessionId = initialDriverSessionId
    this.ctx.on('session/event', (target, event) => {
      const eventType: string = event.type
      if (target.id !== this.id || eventType !== 'sandbox/mode') return
      this.schedulePermissionSync()
    }, { global: true })
  }

  get status(): AgentStatus {
    return this.phase.kind === 'idle' || this.phase.kind === 'maintenance' ? 'idle' : 'running'
  }

  private setPhase(next: Phase): void {
    const previousStatus = this.status
    this.phase = next
    const status = this.status
    if (status !== previousStatus) {
      this.dispatch.emit('agent/status', { status })
    }
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    const wakingAfterAbort = wakeup && this.phase.kind !== 'idle' && this.phase.abort.signal.aborted
    const resolvedTarget = wakingAfterAbort ? 'next-turn' : target
    this.inbox.splice(resolvedTarget, Infinity, 0, [message])
    if (wakeup) this.wakeDriver(wakingAfterAbort)
  }

  /** Queue input for the next turn.
   * @param input - Message delivered by the host.
   */
  followup(input: UserMessage): void {
    this.send(input, 'next-turn', true)
  }

  /** Queue steering input at the next step.
   * @param input - Message delivered by the host.
   */
  steer(input: UserMessage): void {
    this.send(input, 'next-step', true)
  }

  /** Queue user and scheduled input for the external session.
   * @param input - Message delivered by the host.
   */
  inject(input: UserMessage): void {
    // External harnesses own their prompt, tool, and policy pipeline. Only user
    // or scheduled messages are queued; DSH-internal loop notices do not apply.
    const kind: string = input.source.kind
    if (kind !== 'user' && kind !== 'schedule') return
    this.send(input, 'next-step', false)
  }

  /** Start draining pending inbox work without queueing an extra message. */
  wake(): void {
    if (!this.inbox.hasPending || this.lifetimeSignal.aborted) return
    this.wakeDriver(this.phase.kind !== 'idle' && this.phase.abort.signal.aborted)
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    try {
      if (!options.keepInbox) this.inbox.clear()
    } finally {
      this.abortNonBlockingApprovals()
      if (this.phase.kind !== 'idle') {
        if (!options.keepInbox) this.phase.wakeRequested = false
        this.phase.abort.abort(cause)
      }
      const live = this.driverSession
      if (live !== undefined) {
        void live.interrupt().catch(() => {
          // Interrupt errors on closing/idle driver sessions are non-fatal during cancel.
        })
      }
    }
  }

  /**
   * Bind native history before any new driver work starts.
   * @param nativeId - native conversation to resume on the next user turn.
   * @param offset - previously committed turn count.
   * @param events - history suffix validated on append.
   * @returns whether this idle agent still owns the expected prefix.
   */
  importHistory(nativeId: string, offset: number, events: readonly SessionEventInput[]): boolean {
    if (this.phase.kind !== 'idle' || this.phase.lastTurn !== offset || this.inbox.hasPending
      || this.driverSession !== undefined || this.driverSessionId !== undefined && this.driverSessionId !== nativeId) return false
    this.session.append(events)
    this.driverSessionId = nativeId
    this.phase.lastTurn = this.hostCtx.agents.turnBoundaryOf(this.session).lastTurn
    return true
  }

  /** Run exclusive maintenance while the agent is idle.
   * @param job - Operation cancelled on disposal.
   * @returns The result of the operation.
   */
  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.phase.kind !== 'idle') throw new Error(`agent "${this.id}" already has active work`)
    const done = Promise.withResolvers<void>()
    const maintenance: Phase = {
      kind: 'maintenance',
      abort: new AbortController(),
      lastTurn: this.phase.lastTurn,
      wakeRequested: false,
    }
    this.setPhase(maintenance)
    this.activityDone = done.promise
    return (async () => {
      try {
        return await job(maintenance.abort.signal)
      } finally {
        this.setPhase({ kind: 'idle', lastTurn: maintenance.lastTurn })
        const cause = abortedCancelCause(maintenance.abort.signal)
        if (cause?.kind !== 'disposed' && maintenance.wakeRequested && this.inbox.hasPending) this.wakeDriver()
        done.resolve()
      }
    })()
  }

  async whenIdle(): Promise<void> {
    let activity: Promise<void>
    do {
      await (activity = this.activityDone)
    } while (activity !== this.activityDone)
  }

  /** Release the underlying external driver session while idle, preserving listeners and resume state. */
  async releaseDriver(): Promise<void> {
    if (this.phase.kind !== 'idle') return
    const live = this.driverSession
    if (live === undefined) return
    if (this.driverSessionId !== undefined && !(live.resumable ?? this.driver.capabilities.resume)) return
    this.driverSession = undefined
    await live.close()
  }

  /** Close the underlying external driver session and listeners during teardown. */
  async closeDriver(): Promise<void> {
    this.abortNonBlockingApprovals()
    const live = this.driverSession
    this.driverSession = undefined
    if (live !== undefined) {
      await live.close()
    }
    if (this.nonBlockingTasks.size > 0) {
      await Promise.allSettled([...this.nonBlockingTasks])
    }
  }

  private abortNonBlockingApprovals(controllers: Iterable<AbortController> = this.nonBlockingApprovals): void {
    for (const controller of [...controllers]) {
      this.nonBlockingApprovals.delete(controller)
      controller.abort()
    }
  }

  private wakeDriver(wakeAfterAbort = false): void {
    if (this.lifetimeSignal.aborted) return
    if (this.phase.kind !== 'idle') {
      const reason = abortedCancelCause(this.phase.abort.signal)
      if (reason?.kind !== 'disposed' && (this.phase.kind === 'maintenance' || wakeAfterAbort || reason === undefined)) {
        this.phase.wakeRequested = true
      }
      return
    }
    const driver = Promise.withResolvers<void>()
    this.activityDone = driver.promise
    this.setPhase({
      kind: 'running',
      abort: new AbortController(),
      turn: this.phase.lastTurn,
      step: 0,
      wakeRequested: false,
    })
    this.hostCtx.agents.withInitiator(this, () => this.kick()).then(driver.resolve, driver.reject)
  }

  private throwError(error: unknown): never {
    const turn = this.phase.kind === 'running' ? this.phase.turn : this.phase.lastTurn
    const step = this.phase.kind === 'running' ? this.phase.step : 0
    this.dispatch.emit('agent/error', { turn, step, error })
    throw error
  }

  private async kick(): Promise<void> {
    try {
      while (await this.runTurn()) {}
    } catch (_driverContained: unknown) {
      // Reported failures and cancellation are contained at the driver boundary.
    } finally {
      if (this.phase.kind === 'running') {
        const { turn, wakeRequested } = this.phase
        this.setPhase({ kind: 'idle', lastTurn: turn })
        if (wakeRequested && this.inbox.hasPending) this.wakeDriver()
      }
    }
  }

  private currentPermissionPreset(): string | undefined {
    const presets = this.hostCtx.get('permissionPresets')
    if (presets === undefined) return undefined
    return presets.current(this.session)
  }

  private permissionChangeNeedsRelaunch(desiredMode: string): boolean {
    return this.driver.id === 'antigravity'
      && this.activePermissionMode !== desiredMode
      && (this.activePermissionMode === 'yolo' || desiredMode === 'yolo')
  }

  private schedulePermissionSync(): void {
    if (this.lifetimeSignal.aborted || this.permissionSyncQueued) return
    this.permissionSyncQueued = true
    this.permissionSync = this.permissionSync
      .then(async () => {
        this.permissionSyncQueued = false
        await this.syncPermissionMode()
      })
      .catch((cause: unknown) => {
        this.permissionSyncQueued = false
        if (!this.lifetimeSignal.aborted) {
          this.hostCtx.logger.warn(
            `harness "${this.driver.id}" (${this.id}): permission sync failed: ${errorChain(cause)}`,
          )
        }
      })
  }

  private async syncPermissionMode(): Promise<void> {
    if (this.lifetimeSignal.aborted) return
    const desiredMode = permissionModeFor(this.driver.id, this.currentPermissionPreset())
    if (desiredMode === this.activePermissionMode) return
    const liveSession = this.driverSession
    if (liveSession === undefined) return
    if (this.permissionChangeNeedsRelaunch(desiredMode)) {
      if (this.phase.kind === 'running' && !this.phase.abort.signal.aborted) {
        this.restartForPermissionChange()
      }
      return
    }
    if (liveSession.disconnected === true) return
    await liveSession.setPermissionMode(desiredMode)
    this.activePermissionMode = desiredMode
  }

  private restartForPermissionChange(): void {
    if (this.phase.kind !== 'running') return
    const liveSession = this.driverSession
    this.followup(createUserMessage({
      content: [{
        type: 'text',
        text: 'The permission preset changed while this turn was running. The external session is restarting with the new permission mode; continue the same task from where you left off.',
      }],
      source: { kind: 'harness-permission-change' },
    }))
    this.phase.abort.abort({ kind: 'user' })
    if (liveSession !== undefined) {
      void liveSession.interrupt().catch(() => {
        // The interrupted turn is ending for the permission restart; cleanup failures do not change that.
      })
    }
  }

  private currentModelSelection(): { model?: string; reasoningEffort?: string } {
    const sel = this.model.current()
    if (sel === undefined) return {}
    if (sel.provider !== this.driver.id) return {}
    return {
      model: sel.model,
      ...(sel.reasoningEffort === undefined ? {} : { reasoningEffort: sel.reasoningEffort }),
    }
  }

  private async ensureDriverSession(signal: AbortSignal): Promise<HarnessSession> {
    if (this.store.sourceBlocked(this.id)) {
      throw new HarnessError('This import has no independent ACP session. Reconnect the adapter and retry the import.', 'ACP_IMPORT_BLOCKED')
    }
    let session: HarnessSession | undefined
    for (let attempt = 0; attempt < 3; attempt++) {
      const preset = this.currentPermissionPreset()
      const desiredMode = permissionModeFor(this.driver.id, preset)
      const desiredModel = this.currentModelSelection()

      if (this.driverSession?.disconnected || this.permissionChangeNeedsRelaunch(desiredMode)) {
        const previous = this.driverSession
        this.driverSession = undefined
        this.activePermissionMode = undefined
        await previous?.close()
      }
      if (this.driverSession !== undefined) {
        try {
          session = await this.configureLiveSession(this.driverSession, desiredMode, desiredModel)
        } catch (cause) {
          const previous = this.driverSession
          this.driverSession = undefined
          this.activePermissionMode = undefined
          await previous.close()
          throw cause
        }
        if (permissionModeFor(this.driver.id, this.currentPermissionPreset()) === desiredMode) return session
        continue
      }

      const cwd = this.session.header.cwd ?? process.cwd()
      const modelSelection = desiredModel.model === undefined
        ? undefined
        : {
          model: desiredModel.model,
          ...(desiredModel.reasoningEffort === undefined ? {} : { reasoningEffort: desiredModel.reasoningEffort }),
        }

      const launch = this.resolveLaunchContext?.(cwd)
      const env = launch?.env
      const mcpServers = launch?.mcpServers
      const instructionsAppend = launch?.instructionsAppend

      const created = this.driverSessionId !== undefined
        ? await this.driver.resume({
          state: {
            driverSessionId: this.driverSessionId,
            cwd,
            ...(modelSelection === undefined ? {} : { model: modelSelection }),
            permissionMode: desiredMode,
          },
          ...(modelSelection === undefined ? {} : { model: modelSelection }),
          permissionMode: desiredMode,
          ...(env === undefined ? {} : { env }),
          ...(mcpServers === undefined ? {} : { mcpServers }),
          ...(instructionsAppend === undefined ? {} : { instructionsAppend }),
          signal,
        })
        : await this.driver.create({
          cwd,
          ...(modelSelection === undefined ? {} : { model: modelSelection }),
          permissionMode: desiredMode,
          ...(env === undefined ? {} : { env }),
          ...(mcpServers === undefined ? {} : { mcpServers }),
          ...(instructionsAppend === undefined ? {} : { instructionsAppend }),
          signal,
        })

      try {
        if (created.state.driverSessionId !== undefined) {
          await this.store.updateDriverSessionId(this.id, this.driver.id, created.state.driverSessionId, cwd)
          this.driverSessionId = created.state.driverSessionId
        }
        if (instructionsAppend && this.phase.kind === 'running') {
          const { turn, step } = this.phase
          const message = createDeveloperMessage({
            source: { kind: 'harness-instructions', form: 'catalog' },
            content: [{ type: 'text', text: instructionsAppend }],
          })
          this.session.append('developer/message', { turn, step, message }, { surfaceOp: 'append' })
        }
      } catch (cause) {
        await created.close()
        throw cause
      }
      this.driverSession = created
      this.activePermissionMode = desiredMode
      this.activeModelId = desiredModel.model
      this.activeReasoningEffort = desiredModel.reasoningEffort
      session = created
      if (permissionModeFor(this.driver.id, this.currentPermissionPreset()) === desiredMode) return created
    }
    if (session === undefined) throw new HarnessError('Unable to establish the external session.', 'HARNESS_SESSION_MISSING')
    return session
  }

  private async configureLiveSession(
    session: HarnessSession,
    desiredMode: string,
    desiredModel: ReturnType<DriverAgent['currentModelSelection']>,
  ): Promise<HarnessSession> {
    if (this.activePermissionMode !== desiredMode || (session.state.permissionMode && session.state.permissionMode !== desiredMode)) {
      await session.setPermissionMode(desiredMode)
      this.activePermissionMode = desiredMode
    }
    if (desiredModel.model !== undefined
      && (desiredModel.model !== this.activeModelId
        || desiredModel.reasoningEffort !== this.activeReasoningEffort)) {
      await session.selectModel({
        model: desiredModel.model,
        ...(desiredModel.reasoningEffort === undefined ? {} : { reasoningEffort: desiredModel.reasoningEffort }),
      })
      this.activeModelId = desiredModel.model
      this.activeReasoningEffort = desiredModel.reasoningEffort
    }
    return session
  }

  private launchNonBlockingApproval(
    liveSession: HarnessSession,
    request: HarnessApprovalRequest,
    withdrawn: AbortSignal | undefined,
  ): AbortController {
    const controller = new AbortController()
    this.nonBlockingApprovals.add(controller)
    const onWithdrawn = (): void => {
      if (withdrawn?.reason !== 'turn-ended') {
        controller.abort(withdrawn?.reason)
      }
    }
    withdrawn?.addEventListener('abort', onWithdrawn, { once: true })
    const signal = AbortSignal.any([controller.signal, this.lifetimeSignal])
    const task = this.handleNonBlockingApproval(liveSession, request, withdrawn, signal)
      .catch((cause: unknown) => {
        if (!signal.aborted) {
          this.hostCtx.logger.warn('Non-blocking external request failed: %s', errorChain(cause))
        }
      })
      .finally(() => {
        withdrawn?.removeEventListener('abort', onWithdrawn)
        this.nonBlockingApprovals.delete(controller)
        this.nonBlockingTasks.delete(task)
      })
    this.nonBlockingTasks.add(task)
    return controller
  }

  private async handleNonBlockingApproval(
    liveSession: HarnessSession,
    request: HarnessApprovalRequest,
    withdrawn: AbortSignal | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const allowOption = request.options.find(opt => opt.kind === 'allow' || opt.kind === 'allow-always') ?? request.options[0]
    const denyOption = request.options.find(opt => opt.kind === 'deny') ?? request.options[request.options.length - 1]
    const allowId = allowOption?.id ?? 'allow'
    const denyId = denyOption?.id ?? 'deny'

    const tryApprove = async (decision: HarnessApprovalDecision): Promise<boolean> => {
      if (withdrawn?.aborted) return false
      try {
        await liveSession.approve(decision)
        return true
      } catch (cause) {
        if (cause instanceof HarnessError && cause.code === 'ACP_REQUEST_EXPIRED') return false
        throw cause
      }
    }

    if (request.name !== 'AskUserQuestion') {
      const liveSignal = withdrawn ? AbortSignal.any([withdrawn, signal]) : signal
      if (liveSignal.aborted) return
      await this.handleApprovalRequest(liveSession, request, liveSignal)
      return
    }

    const parsed = parseClaudeAskUserQuestions(request.input)
    const userQuestions = this.hostCtx.get('userQuestions')
    if (parsed === undefined || userQuestions === undefined) {
      await tryApprove({ requestId: request.requestId, optionId: denyId })
      return
    }

    const isAborted = (): boolean => signal.aborted

    let answer: Awaited<ReturnType<typeof userQuestions.ask>>
    try {
      answer = await userQuestions.ask({
        agent: this,
        questions: parsed.items,
        signal,
      })
    } catch (cause) {
      if (isAborted()) return
      if (!withdrawn?.aborted) {
        this.hostCtx.logger.warn('Non-blocking external question failed: %s', errorChain(cause))
        await tryApprove({ requestId: request.requestId, optionId: denyId })
      }
      return
    }

    if (isAborted()) return
    const decision: HarnessApprovalDecision = {
      requestId: request.requestId,
      optionId: allowId,
      updatedInput: buildClaudeAskUserAnswers(parsed, answer),
      responses: answer.answers,
    }
    if (await tryApprove(decision)) return

    // The originating turn completed before the user answered; continue with a follow-up turn.
    const text = formatAskUserFollowupText(parsed, answer)
    if (text === undefined || isAborted()) return
    this.followup(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }))
  }

  private async handleApprovalRequest(
    liveSession: HarnessSession,
    request: HarnessApprovalRequest,
    signal: AbortSignal,
  ): Promise<void> {
    const allowOption = request.options.find(opt => opt.kind === 'allow' || opt.kind === 'allow-always') ?? request.options[0]
    const denyOption = request.options.find(opt => opt.kind === 'deny') ?? request.options[request.options.length - 1]
    const allowId = allowOption?.id ?? 'allow'
    const denyId = denyOption?.id ?? 'deny'

    if (request.name === 'AskUserQuestion') {
      const parsed = parseClaudeAskUserQuestions(request.input)
      const userQuestions = this.hostCtx.get('userQuestions')
      if (parsed === undefined || userQuestions === undefined) {
        await liveSession.approve({ requestId: request.requestId, optionId: denyId })
        return
      }
      try {
        const answer = await userQuestions.ask({
          agent: this,
          questions: parsed.items,
          signal,
        })
        const decision: HarnessApprovalDecision = {
          requestId: request.requestId,
          optionId: allowId,
          updatedInput: buildClaudeAskUserAnswers(parsed, answer),
          responses: answer.answers,
        }
        await liveSession.approve(decision)
      } catch (cause) {
        if (signal.aborted) return
        this.hostCtx.logger.warn('External question failed: %s', errorChain(cause))
        await liveSession.approve({ requestId: request.requestId, optionId: denyId })
      }
      return
    }

    if (this.currentPermissionPreset() === 'danger-full-access') {
      const allowAlways = request.options.find(opt => opt.kind === 'allow-always')?.id ?? allowId
      await liveSession.approve({ requestId: request.requestId, optionId: allowAlways })
      return
    }

    const approval = this.hostCtx.get('approval')
    if (approval === undefined) {
      await liveSession.approve({ requestId: request.requestId, optionId: denyId })
      return
    }

    const outcome = await approval.request({
      agent: this,
      toolName: request.name,
      ...(request.callId === undefined ? {} : { callId: brandString<ToolCallId>(request.callId) }),
      reason: formatHarnessApprovalReason(request),
      signal,
    })
    if (signal.aborted) return
    await liveSession.approve({
      requestId: request.requestId,
      optionId: outcome === 'allowed-once' ? allowId : denyId,
    })
  }

  private async extractAttachments(
    messages: readonly UserMessage[],
    signal: AbortSignal,
  ): Promise<HarnessAttachment[]> {
    const store = this.hostCtx.get('attachments')
    const result: HarnessAttachment[] = []

    for (const message of messages) {
      for (const block of message.content) {
        if (block.type === 'image') {
          let hostPath: string | undefined
          if (store !== undefined) {
            try {
              hostPath = store.imageHostPath(block.attachment)
            } catch (error: unknown) {
              this.hostCtx.logger.warn(
                `harness "${this.driver.id}" (${this.id}): imageHostPath failed: ${errorChain(error)}`,
              )
            }
          }
          let data: Uint8Array | undefined
          let mediaType: string = block.attachment.mediaType
          if (store !== undefined && block.offloaded !== true) {
            const stored = await store.readImage(block.attachment, signal)
            data = stored.data
            mediaType = stored.ref.mediaType
          }
          if (hostPath !== undefined || data !== undefined) {
            result.push({
              kind: 'image',
              mediaType,
              ...(block.attachment.name === undefined ? {} : { name: block.attachment.name }),
              ...(hostPath === undefined ? {} : { path: hostPath }),
              ...(data === undefined ? {} : { data }),
            })
          } else throw new HarnessError('Image attachment unavailable.', 'HARNESS_ATTACHMENT')
        } else if (block.type === 'file') {
          let hostPath: string | undefined
          if (store !== undefined) {
            try {
              hostPath = store.fileHostPath(block.attachment)
            } catch (error: unknown) {
              this.hostCtx.logger.warn(
                `harness "${this.driver.id}" (${this.id}): fileHostPath failed: ${errorChain(error)}`,
              )
            }
          }
          if (hostPath !== undefined) {
            result.push({
              kind: 'file',
              name: block.attachment.name,
              path: hostPath,
            })
          } else throw new HarnessError('File attachment unavailable.', 'HARNESS_ATTACHMENT')
        }
      }
    }

    return result
  }

  private async runTurn(): Promise<boolean> {
    if (this.phase.kind !== 'running') {
      this.throwError(new Error(`agent "${this.id}": turn without driver reservation`))
    }
    const phase = this.phase
    const { signal } = phase.abort
    signal.throwIfAborted()

    const turn = phase.turn + 1
    try {
      this.session.append('turn/start', { turn })
    } catch (error: unknown) {
      this.throwError(error)
    }
    phase.turn = turn
    phase.step = 0

    let turnEnds: TurnEndReason = { kind: 'completed' }
    const turnNonBlockingApprovals = new Set<AbortController>()

    try {
      const claimed = this.inbox.claim('next-turn', turn)
      if (claimed.length === 0) {
        return false
      }
      this.abortNonBlockingApprovals()
      signal.throwIfAborted()

      let step = 1
      phase.step = step
      const turnState = { stepOpen: true, stepHasToolCalls: false }
      this.session.append('step/start', { turn, step })

      for (const message of claimed) {
        this.session.append('user/message', message, { surfaceOp: 'append' })
      }

      const promptText = extractPromptText(claimed)
      let attachments: HarnessAttachment[]
      let liveSession: HarnessSession
      try {
        attachments = await this.extractAttachments(claimed, signal)
        liveSession = await this.ensureDriverSession(signal)
        signal.throwIfAborted()
      } catch (cause) {
        this.session.append('step/end', { turn, step })
        throw cause
      }

      const modelId = liveSession.state.model?.model ?? this.activeModelId ?? this.currentModelSelection().model ?? 'default'
      let live = this.openStreamAttempt(turn, step)
      let blockIndex = 0
      let openBlock: {
        type: 'text' | 'reasoning'
        index: number
        text: string
        normalizer: MarkdownFileLinkNormalizer
      } | undefined
      let streamedTextThisStep = false
      let streamedReasoningThisStep = false
      const pendingToolResults = new Map<ToolCallId, PendingToolResult>()
      const unfinished = new Set<ToolCallId>()
      const seenCallIds = new Set<ToolCallId>()
      let turnEndedReason: 'completed' | 'interrupted' | 'error' | undefined
      let turnEndedError: string | undefined

      const emitNormalizedDelta = (block: NonNullable<typeof openBlock>, text: string): void => {
        if (text === '') return
        block.text += text
        if (block.type === 'text') {
          live.push({ type: 'text-delta', index: block.index, text })
        } else {
          live.push({ type: 'reasoning-delta', index: block.index, text })
        }
      }

      const closeOpenTextBlock = (): void => {
        if (openBlock === undefined) return
        emitNormalizedDelta(openBlock, openBlock.normalizer.flush())
        const block: ContentBlock = openBlock.type === 'text'
          ? { type: 'text', text: openBlock.text }
          : { type: 'reasoning', text: openBlock.text }
        live.push({ type: 'block-end', index: openBlock.index, block })
        openBlock = undefined
      }

      /**
       * Record the canonical V4 `tool/call` + `tool/result` pair for every
       * tool-call block advertised in the just-committed `assistant/message`.
       */
      const recordToolLifecycles = (committedBlocks: readonly ContentBlock[]): void => {
        for (const block of committedBlocks) {
          if (block.type !== 'tool-call') continue
          const callSeq = this.session.append('tool/call', {
            turn,
            step,
            callId: block.id,
            name: block.name,
            arguments: block.arguments,
          }).seq
          const matched = pendingToolResults.get(block.id)
          if (matched !== undefined) pendingToolResults.delete(block.id)
          const resultMessage = createToolResultMessage({
            callId: block.id,
            content: [{ type: 'text', text: matched?.content ?? '(no tool output recorded)' }],
            isError: matched === undefined ? true : matched.isError,
          })
          this.session.append(
            'tool/result',
            { turn, step, message: resultMessage },
            { surfaceOp: 'append', sourceEventSeqs: [callSeq] },
          )
        }
        pendingToolResults.clear()
      }

      const settleCurrentStep = (finishKind: 'stop' | 'tool-calls'): void => {
        closeOpenTextBlock()
        const blocks = live.blocks()
        let committedBlocks: readonly ContentBlock[] = []
        if (blocks.length > 0 || live.isStarted) {
          live.push({ type: 'finish', reason: { kind: finishKind } })
          committedBlocks = blocks.length > 0 ? blocks : [{ type: 'text', text: '' }]
          const message = createAssistantMessage({
            content: committedBlocks,
            source: { provider: this.driver.id, model: modelId },
          })
          live.settle('assistant/message', () => this.session.append('assistant/message', {
            turn,
            step,
            message,
            ...(live.usage === undefined ? {} : { usage: live.usage }),
            stream: live.stream,
          }, { surfaceOp: 'append' }).seq)
        }
        recordToolLifecycles(committedBlocks)
        if (turnState.stepOpen) {
          this.session.append('step/end', { turn, step })
          turnState.stepOpen = false
        }
      }

      const advanceStepIfNeeded = (): void => {
        if (pendingToolResults.size === 0 || unfinished.size) return
        settleCurrentStep('tool-calls')
        step += 1
        phase.step = step
        this.session.append('step/start', { turn, step })
        turnState.stepOpen = true
        live = this.openStreamAttempt(turn, step)
        blockIndex = 0
        openBlock = undefined
        streamedTextThisStep = false
        streamedReasoningThisStep = false
        turnState.stepHasToolCalls = false
      }

      const pushTextDelta = (kind: 'text' | 'reasoning', delta: string): void => {
        if (delta === '') return
        advanceStepIfNeeded()
        if (openBlock !== undefined && openBlock.type !== kind) {
          closeOpenTextBlock()
        }
        if (openBlock === undefined) {
          const index = blockIndex++
          openBlock = { type: kind, index, text: '', normalizer: new MarkdownFileLinkNormalizer() }
          live.push({ type: 'block-start', index, blockType: kind })
        }
        if (kind === 'text') streamedTextThisStep = true
        else streamedReasoningThisStep = true
        emitNormalizedDelta(openBlock, openBlock.normalizer.push(delta))
      }

      const turnId: HarnessTurnId = randomUUID()
      const handleEvent = async (event: HarnessEvent): Promise<void> => {
        switch (event.type) {
          case 'session/opened':
          case 'session/state': {
            const nativeId = event.state.driverSessionId
            if (nativeId !== undefined && nativeId !== this.driverSessionId) {
              await this.store.updateDriverSessionId(this.id, this.driver.id, nativeId, event.state.cwd)
              this.driverSessionId = nativeId
            }
            break
          }
          case 'message/delta': {
            pushTextDelta(event.block, event.delta)
            break
          }
          case 'message/completed': {
            for (const block of event.content) {
              if (block.type === 'text' && !streamedTextThisStep && block.text !== '') {
                pushTextDelta('text', block.text)
              } else if (block.type === 'reasoning' && !streamedReasoningThisStep && block.text !== '') {
                pushTextDelta('reasoning', block.text)
              }
            }
            break
          }
          case 'tool/call': {
            advanceStepIfNeeded()
            closeOpenTextBlock()
            const callId = brandString<ToolCallId>(event.callId)
            if (seenCallIds.has(callId)) break
            seenCallIds.add(callId)
            unfinished.add(callId)
            const input = normalizeToolInput(event.input)
            const serialized = JSON.stringify(input)
            const index = blockIndex++
            const block: ToolCallBlock = { type: 'tool-call', id: callId, name: event.name, arguments: serialized }
            live.push({ type: 'block-start', index, blockType: 'tool-call' })
            live.push({ type: 'tool-call-delta', index, id: callId, name: event.name, argumentsDelta: serialized })
            live.push({ type: 'block-end', index, block })
            turnState.stepHasToolCalls = true
            break
          }
          case 'tool/result': {
            const callId = brandString<ToolCallId>(event.callId)
            if (!unfinished.delete(callId)) break
            pendingToolResults.set(callId, {
              callId,
              content: event.content,
              isError: event.isError === true,
            })
            break
          }
          case 'approval-request': {
            const withdrawn = liveSession.approvalSignal?.(event.requestId)
            if (withdrawn?.aborted) break
            if (event.nonBlocking) {
              const controller = this.launchNonBlockingApproval(liveSession, event, withdrawn)
              turnNonBlockingApprovals.add(controller)
              break
            }
            try {
              await this.handleApprovalRequest(liveSession, event, withdrawn ? AbortSignal.any([withdrawn, signal]) : signal)
            } catch (cause) {
              if (!withdrawn?.aborted) throw cause
            }
            break
          }
          case 'usage': {
            const usage: TokenUsage = {
              inputTokens: event.inputTokens ?? 0,
              outputTokens: event.outputTokens ?? 0,
              ...(event.totalTokens === undefined ? {} : { totalTokens: event.totalTokens }),
              ...(event.cacheReadTokens === undefined ? {} : { cacheReadTokens: event.cacheReadTokens }),
              ...(event.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: event.cacheWriteTokens }),
            }
            live.push({ type: 'usage', usage })
            break
          }
          case 'title': {
            const titles = this.hostCtx.get('sessionTitle')
            if (titles !== undefined && event.title.trim() !== '') {
              try {
                titles.rename(this.session, event.title.trim())
              } catch (_invalidTitle: unknown) {
                // Invalid or duplicate title updates from external drivers are non-fatal.
              }
            }
            break
          }
          case 'turn/ended': {
            turnEndedReason = event.reason
            turnEndedError = event.error
            break
          }
          case 'error': {
            turnEndedError ??= event.message
            break
          }
          default:
            break
        }
      }

      try {
        for await (const event of liveSession.send({
          turnId,
          text: promptText,
          ...(attachments.length > 0 ? { attachments } : {}),
          signal,
        })) {
          signal.throwIfAborted()
          await handleEvent(event)
        }
        signal.throwIfAborted()
      } catch (error: unknown) {
        let committedInterrupted: readonly ContentBlock[] = []
        if (live.isStarted && !live.ended) {
          closeOpenTextBlock()
          const interrupted = signal.aborted ? live.interruptedBlocks() : []
          if (interrupted.length > 0) {
            committedInterrupted = interrupted
            live.settle('assistant/message', () => this.session.append('assistant/message', {
              turn,
              step,
              message: createAssistantMessage({
                content: interrupted,
                source: { provider: this.driver.id, model: modelId },
              }),
              interrupted: true,
              ...(live.usage === undefined ? {} : { usage: live.usage }),
              stream: live.stream,
            }, { surfaceOp: 'append' }).seq)
          } else {
            live.settle('assistant/attempt', () => this.session.append('assistant/attempt', {
              turn,
              step,
              stream: live.stream,
            }).seq)
          }
        }
        recordToolLifecycles(committedInterrupted)
        if (turnState.stepOpen) {
          this.session.append('step/end', { turn, step })
          turnState.stepOpen = false
        }
        throw error
      }

      if (turnEndedReason === 'error' || turnEndedReason === undefined) {
        const messageText = turnEndedError ?? `${this.driver.displayName} turn failed`
        if (live.isStarted && !live.ended) {
          live.settle('assistant/attempt', () => this.session.append('assistant/attempt', {
            turn,
            step,
            stream: live.stream,
          }).seq)
        }
        pendingToolResults.clear()
        if (turnState.stepOpen) {
          this.session.append('step/end', { turn, step })
          turnState.stepOpen = false
        }
        throw new HarnessError(messageText, 'HARNESS_TURN_FAILED')
      }

      if (turnEndedReason === 'interrupted') {
        closeOpenTextBlock()
        const interrupted = live.interruptedBlocks()
        let committedInterrupted: readonly ContentBlock[] = []
        if (interrupted.length > 0) {
          committedInterrupted = interrupted
          live.settle('assistant/message', () => this.session.append('assistant/message', {
            turn,
            step,
            message: createAssistantMessage({
              content: interrupted,
              source: { provider: this.driver.id, model: modelId },
            }),
            interrupted: true,
            ...(live.usage === undefined ? {} : { usage: live.usage }),
            stream: live.stream,
          }, { surfaceOp: 'append' }).seq)
        } else if (live.isStarted && !live.ended) {
          live.settle('assistant/attempt', () => this.session.append('assistant/attempt', {
            turn,
            step,
            stream: live.stream,
          }).seq)
        }
        recordToolLifecycles(committedInterrupted)
        if (turnState.stepOpen) {
          this.session.append('step/end', { turn, step })
          turnState.stepOpen = false
        }
        turnEnds = { kind: 'aborted', reason: this.lifetimeSignal.aborted ? { kind: 'disposed' } : { kind: 'user' } }
        return false
      }

      // Normal completion: settle final step and record remaining tool results.
      if (!live.isStarted && pendingToolResults.size === 0) {
        const fallbackBlock: TextBlock = { type: 'text', text: '' }
        live.start()
        live.push({ type: 'block-start', index: 0, blockType: 'text' })
        live.push({ type: 'block-end', index: 0, block: fallbackBlock })
      }
      settleCurrentStep(turnState.stepHasToolCalls && pendingToolResults.size > 0 ? 'tool-calls' : 'stop')
      turnEnds = { kind: 'completed' }
    } catch (error: unknown) {
      const cause = abortedCancelCause(signal)
      if (cause !== undefined) {
        turnEnds = { kind: 'aborted', reason: cause }
        throw error
      }
      if (this.lifetimeSignal.aborted) {
        turnEnds = { kind: 'aborted', reason: { kind: 'disposed' } }
        throw error
      }
      turnEnds = {
        kind: 'error',
        error: error instanceof HarnessError
          ? { message: error.message, code: error.code }
          : { message: errorChain(error), code: 'UNKNOWN' },
      }
      this.throwError(error)
    } finally {
      if (turnEnds.kind !== 'completed') {
        this.abortNonBlockingApprovals(turnNonBlockingApprovals)
      }
      try {
        this.session.append('turn/end', { turn, reason: turnEnds })
      } catch (error: unknown) {
        this.throwError(error)
      }
    }

    if (!this.inbox.hasPending) return false
    phase.abort = new AbortController()
    phase.wakeRequested = false
    phase.step = 0
    return true
  }

  private openStreamAttempt(turn: number, step: number): DriverStreamAttempt {
    return new DriverStreamAttempt(
      this.session.id,
      ++this.assistantAttemptCounter,
      () => ++this.assistantStreamRevision,
      turn,
      step,
      (frame) => { this.dispatch.emit('agent/assistant-stream', { frame }) },
    )
  }
}
