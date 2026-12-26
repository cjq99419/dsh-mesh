/** Antigravity sessions through the installed agy ACP server. */
import { AcpDriver, type AcpDriverOptions } from '@deepseek-ai/dsh-harness-acp-client'

/** Mesh's Antigravity driver. The executable must provide the acp subcommand. */
export class AntigravityDriver extends AcpDriver {
  constructor(options?: AcpDriverOptions) {
    super({
      id: 'antigravity', displayName: 'Antigravity', executable: 'agy',
      prefixes: ['GEMINI_', 'GOOGLE_', 'ANTIGRAVITY_', 'AGY_'], apiKey: 'GEMINI_API_KEY', baseUrl: 'GOOGLE_GEMINI_BASE_URL', keyMethod: 'gemini-api-key',
      login: 'agy acp --login', defaultMode: 'default',
    }, options)
  }
}

export default AntigravityDriver
