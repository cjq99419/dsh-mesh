/** Claude Code sessions through the published Claude Agent ACP server. */
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { AcpDriver, type AcpDriverOptions } from '@deepseek-ai/dsh-harness-acp-client'

const ASAR_SEGMENT = /([\\/])app\.asar([\\/])/

function resolveUnpackedClaudeBinary(adapterEntry: string): string | undefined {
  if (!ASAR_SEGMENT.test(adapterEntry)) return undefined
  const ext = process.platform === 'win32' ? '.exe' : ''
  const candidates = process.platform === 'linux'
    ? [
      `@anthropic-ai/claude-agent-sdk-linux-${process.arch}/claude${ext}`,
      `@anthropic-ai/claude-agent-sdk-linux-${process.arch}-musl/claude${ext}`,
    ]
    : [`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude${ext}`]
  let sdkReq: NodeJS.Require
  try {
    sdkReq = createRequire(createRequire(adapterEntry).resolve('@anthropic-ai/claude-agent-sdk'))
  } catch (_missingSdk: unknown) {
    // Non-standard layouts without the bundled SDK fall back to claude-agent-acp's own lookup.
    return undefined
  }
  for (const candidate of candidates) {
    let resolved: string
    try {
      resolved = sdkReq.resolve(candidate)
    } catch (_missingPlatformPkg: unknown) {
      // Optional platform package for another target; try remaining candidates.
      continue
    }
    const unpacked = resolved.replace(ASAR_SEGMENT, '$1app.asar.unpacked$2')
    if (existsSync(unpacked)) return unpacked
  }
  return undefined
}

/** Mesh's Claude Code driver. Executable overrides must speak ACP. */
export class ClaudeCodeDriver extends AcpDriver {
  constructor(options?: AcpDriverOptions) {
    const entry = fileURLToPath(new URL('./dist/index.js', import.meta.resolve('@agentclientprotocol/claude-agent-acp/package.json')))
    const unpackedBinary = resolveUnpackedClaudeBinary(entry)
    super({
      id: 'claude-code', displayName: 'Claude Code', executable: 'claude-agent-acp',
      entry,
      ...(unpackedBinary === undefined ? {} : { defaultEnv: { CLAUDE_CODE_EXECUTABLE: unpackedBinary } }),
      prefixes: ['ANTHROPIC_', 'CLAUDE_CODE_', 'CLAUDE_CONFIG_DIR'], apiKey: 'ANTHROPIC_API_KEY', baseUrl: 'ANTHROPIC_BASE_URL', login: 'claude auth login', defaultMode: 'default',
    }, options)
  }
}

export default ClaudeCodeDriver
