/** Claude Code sessions through the published Claude Agent ACP server. */
import { fileURLToPath } from 'node:url'
import { AcpDriver, type AcpDriverOptions } from '@deepseek-ai/dsh-harness-acp-client'

/** Mesh's Claude Code driver. Executable overrides must speak ACP. */
export class ClaudeCodeDriver extends AcpDriver {
  constructor(options?: AcpDriverOptions) {
    super({
      id: 'claude-code', displayName: 'Claude Code', executable: 'claude-agent-acp',
      entry: fileURLToPath(new URL('./dist/index.js', import.meta.resolve('@agentclientprotocol/claude-agent-acp/package.json'))),
      prefixes: ['ANTHROPIC_', 'CLAUDE_CODE_', 'CLAUDE_CONFIG_DIR'], apiKey: 'ANTHROPIC_API_KEY', baseUrl: 'ANTHROPIC_BASE_URL', login: 'claude auth login', defaultMode: 'default',
    }, options)
  }
}

export default ClaudeCodeDriver
