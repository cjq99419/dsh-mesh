/** Read optional ACP v1 metadata without treating arbitrary wire values as controls or usage. */
import type { Usage } from '@agentclientprotocol/sdk/unstable'

/** Read a JSON object from an extension payload.
 * @param value - Untrusted field.
 * @returns The object's fields or an empty record.
 */
export function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Read the versioned extension shared by the Claude Code and Codex servers.
 * @param meta - ACP metadata on an option, update or response.
 * @returns Recognized extension fields only for version 1.
 */
export function air(meta: unknown): Record<string, unknown> {
  const data = fields(fields(fields(meta).jetbrains).air)
  return data.version === 1 ? data : {}
}

/** Extract a failure reported alongside an otherwise successful prompt response.
 * @param meta - Update or prompt metadata.
 * @returns A failure summary for terminal errors only.
 */
export function sessionFailure(meta: unknown): string | undefined {
  const failure = fields(air(meta).sessionFailure)
  if (failure.severity !== 'error') return
  return typeof failure.title === 'string' && failure.title.trim() ? failure.title : 'ACP session failed.'
}

/** Read the prompt total without counting subsidiary models or cumulative session usage twice.
 * @param meta - Prompt response extensions.
 * @returns Valid counts from the provider, when available.
 */
export function promptUsage(meta: unknown): Usage | undefined {
  const root = fields(meta)
  const data = fields(fields(root.quota).token_count ?? fields(root.antigravity).turnUsage)
  const count = (key: string) => {
    const value = data[key]
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
  }
  const inputTokens = count('inputTokens')
  const outputTokens = count('outputTokens')
  const cachedReadTokens = count('cachedReadTokens') ?? count('cachedInputTokens')
  const cachedWriteTokens = count('cachedWriteTokens')
  const totalTokens = count('totalTokens') ?? (inputTokens != null && outputTokens != null ? inputTokens + outputTokens : null)
  if (totalTokens != null) return { totalTokens, inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens }
}
