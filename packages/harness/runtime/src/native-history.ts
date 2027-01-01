/** Project completed ACP exchanges into the local Session log. */
import { randomUUID } from 'node:crypto'
import type { HarnessExchange as Exchange } from '@deepseek-ai/dsh-harness-interface'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionEventInput } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-title'
import { normalizeMarkdownFileLinks } from './file-links.ts'

/** Mask common credential patterns in history titles and messages.
 * @param value - text supplied by the adapter.
 * @returns display text for the destination workspace.
 */
export function clean(value: string): string {
  return value.trim()
    .replace(/\b(sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]+)\b/g, '[redacted]')
    .replace(/(\b(?:bearer|[\w-]*(?:api[_-]?key|password|token|secret))["']?\s*[:=]?\s+|\b[\w-]*(?:api[_-]?key|password|token|secret)=)["']?[^\s"',;]+/gi, '$1[redacted]')
}

/** Build one atomic history batch without invoking the model.
 * @param harness - native factory.
 * @param turns - complete source history.
 * @param offset - committed exchange count.
 * @returns Session events for just the new suffix.
 */
export function nativeEvents(harness: string, turns: readonly Exchange[], offset: number): SessionEventInput[] {
  const events: SessionEventInput[] = []
  const id = () => brandString<MessageId>(randomUUID())
  for (const [index, item] of turns.entries()) {
    if (index < offset) continue
    const turn = index + 1
    const step = 1
    events.push(['turn/start', { turn }], ['step/start', { turn, step }],
      ['user/message', { id: id(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: clean(item.user) }] }, { surfaceOp: 'append' }],
      ['assistant/message', { turn, step, stream: [], message: {
        id: id(), role: 'assistant', source: { kind: 'model', provider: harness, model: 'imported' },
        content: [{ type: 'text', text: normalizeMarkdownFileLinks(clean(item.assistant)) }],
      } }, { surfaceOp: 'append' }],
      ['step/end', { turn, step }], ['turn/end', { turn, reason: { kind: 'completed' } }])
  }
  return events
}
