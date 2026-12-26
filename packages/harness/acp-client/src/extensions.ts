/** Read optional ACP v1 metadata without treating arbitrary wire values as controls or usage. */
import type { ToolCallUpdate, Usage } from '@agentclientprotocol/sdk/unstable'

/** Read a JSON object from an extension payload.
 * @param value - Untrusted field.
 * @returns The object's fields or an empty record.
 */
export function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Identify the configured MCP server owning a permissioned tool call, when unambiguous.
 * @param call - Merged tool-call descriptor from ACP notifications and the permission request.
 * @param requestMeta - Top-level metadata on the permission request.
 * @returns The MCP server name, or undefined for non-MCP and ambiguous calls.
 */
export function mcpServer(call: ToolCallUpdate, requestMeta: unknown): string | undefined {
  if (call.name?.startsWith('mcp__')) {
    const rest = call.name.slice(5)
    const sep = rest.indexOf('__')
    if (sep > 0) return rest.slice(0, sep)
  }
  const claudeServer = fields(fields(fields(call._meta).claudeCode).mcpServer).name
  if (typeof claudeServer === 'string' && claudeServer !== '') return claudeServer
  const input = fields(call.rawInput)
  if (call.name === 'call_mcp_tool' && typeof input.ServerName === 'string' && input.ServerName !== '') {
    return input.ServerName
  }
  if (fields(call._meta).is_mcp_tool_call === true && typeof input.server === 'string' && input.server !== '') {
    return input.server
  }
  if (fields(requestMeta).is_mcp_tool_approval === true && typeof input.serverName === 'string' && input.serverName !== '') {
    return input.serverName
  }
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
 * @param response - Prompt response or extension metadata.
 * @returns Valid counts from the provider, when available.
 */
export function promptUsage(response: unknown): Usage | undefined {
  const top = fields(response)
  const hasEnvelope = '_meta' in top || 'stopReason' in top || 'usage' in top
  const root = hasEnvelope ? fields(top._meta) : top
  const data = fields(top.usage ?? fields(root.quota).token_count ?? fields(root.antigravity).turnUsage)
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
