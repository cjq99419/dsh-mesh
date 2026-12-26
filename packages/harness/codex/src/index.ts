/** Codex sessions through the published Codex ACP server. */
import { fileURLToPath } from 'node:url'
import { AcpDriver, type AcpDriverOptions } from '@deepseek-ai/dsh-harness-acp-client'

/** Mesh's Codex driver. Executable overrides must speak ACP. */
export class CodexDriver extends AcpDriver {
  constructor(options?: AcpDriverOptions) {
    super({
      id: 'codex', displayName: 'Codex', executable: 'codex-acp',
      entry: fileURLToPath(import.meta.resolve('@agentclientprotocol/codex-acp')),
      prefixes: ['OPENAI_', 'CODEX_'], apiKey: 'CODEX_API_KEY', baseUrl: 'OPENAI_BASE_URL', keyMethod: 'api-key',
      login: 'codex login', defaultMode: 'workspace-write',
    }, options)
  }
}

export default CodexDriver
