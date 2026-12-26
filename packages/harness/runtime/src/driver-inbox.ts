/**
 * External driver commands for the shared Agent inbox queues.
 *
 * @module @deepseek-ai/dsh-harness-runtime/driver-inbox
 */

import type {
  AgentEventDispatch,
  Inbox as InboxContract,
  InboxState,
  InboxTarget,
} from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEventMap, UserMessage } from '@deepseek-ai/dsh-session'

export { inboxProjectionDefinition as driverInboxProjectionDefinition } from '@deepseek-ai/dsh-agent-loop'

/** Driver-owned durable Inbox facade for {@link DriverAgent}. */
export class DriverInbox implements InboxContract {
  constructor(
    private readonly readState: () => InboxState,
    private readonly session: Session,
    private readonly dispatch: AgentEventDispatch,
  ) {}

  get nextTurn(): readonly UserMessage[] {
    return this.readState()['next-turn']
  }

  get nextStep(): readonly UserMessage[] {
    return this.readState()['next-step']
  }

  /** Whether either pending queue holds messages. */
  get hasPending(): boolean {
    const state = this.readState()
    return state['next-turn'].length > 0 || state['next-step'].length > 0
  }

  clear(): void {
    this.splice('next-step', 0, this.nextStep.length, [])
    this.splice('next-turn', 0, this.nextTurn.length, [])
  }

  /**
   * Claim the next pending batch for a turn.
   * @param target - whether to consume one queued next-turn message in addition to next-step messages.
   * @param turn - turn number claiming these messages.
   * @returns claimed user messages in order.
   */
  claim(target: InboxTarget, turn: number): UserMessage[] {
    const claimed = this.mutate('next-step', 0, this.nextStep.length, [], false)
    if (target === 'next-turn') claimed.push(...this.mutate('next-turn', 0, 1, [], false))
    for (const message of claimed) this.dispatch.emit('agent/inbox/claimed', { message, turn })
    return claimed
  }

  append(target: InboxTarget, message: UserMessage): void {
    this.splice(target, Infinity, 0, [message])
  }

  prepend(target: InboxTarget, message: UserMessage): void {
    this.splice(target, 0, 0, [message])
  }

  replace(messageId: MessageId, newMessage: UserMessage): boolean {
    const found = this.locate(messageId)
    if (found === undefined) return false
    this.splice(found.target, found.index, 1, [newMessage])
    return true
  }

  remove(messageId: MessageId): boolean {
    const found = this.locate(messageId)
    if (found === undefined) return false
    this.splice(found.target, found.index, 1, [])
    return true
  }

  splice(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
  ): UserMessage[] {
    return this.mutate(target, start, deleteCount, inserted, true)
  }

  private locate(messageId: MessageId): { target: InboxTarget; index: number } | undefined {
    const state = this.readState()
    const stepIndex = state['next-step'].findIndex(m => m.id === messageId)
    if (stepIndex !== -1) return { target: 'next-step', index: stepIndex }
    const turnIndex = state['next-turn'].findIndex(m => m.id === messageId)
    if (turnIndex !== -1) return { target: 'next-turn', index: turnIndex }
    return undefined
  }

  private mutate(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
    canceled: boolean,
  ): UserMessage[] {
    const list = this.readState()[target]
    const len = list.length
    const normalizedStart = start < 0
      ? Math.max(len + Math.trunc(start), 0)
      : Math.min(Number.isFinite(start) ? Math.trunc(start) : len, len)
    const normalizedDelete = Math.min(Math.max(Math.trunc(deleteCount), 0), len - normalizedStart)
    if (normalizedDelete === 0 && inserted.length === 0) return []
    const removed = list.slice(normalizedStart, normalizedStart + normalizedDelete)
    const payload: SessionEventMap['agent/inbox/spliced'] = {
      target,
      start: normalizedStart,
      ...(normalizedDelete > 0 ? { removedCount: normalizedDelete } : {}),
      inserted,
      ...(canceled && normalizedDelete > 0 ? { outcome: 'canceled' } : {}),
    }
    this.session.append('agent/inbox/spliced', payload)
    if (canceled) {
      for (const message of removed) this.dispatch.emit('agent/inbox/discarded', { message })
    }
    for (const message of inserted) this.dispatch.emit('agent/inbox/inserted', { message })
    return removed
  }
}
