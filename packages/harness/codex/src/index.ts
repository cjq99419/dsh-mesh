/** Codex sessions through the published Codex ACP server. */
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AcpDriver, type AcpDriverOptions } from '@deepseek-ai/dsh-harness-acp-client'

const ASAR_SEGMENT = /([\\/])app\.asar([\\/])/

const CODEX_TARGETS: Readonly<Record<string, { readonly pkg: string; readonly triple: string }>> = {
  'darwin-arm64': { pkg: '@openai/codex-darwin-arm64', triple: 'aarch64-apple-darwin' },
  'darwin-x64': { pkg: '@openai/codex-darwin-x64', triple: 'x86_64-apple-darwin' },
  'linux-arm64': { pkg: '@openai/codex-linux-arm64', triple: 'aarch64-unknown-linux-musl' },
  'linux-x64': { pkg: '@openai/codex-linux-x64', triple: 'x86_64-unknown-linux-musl' },
  'win32-arm64': { pkg: '@openai/codex-win32-arm64', triple: 'aarch64-pc-windows-msvc' },
  'win32-x64': { pkg: '@openai/codex-win32-x64', triple: 'x86_64-pc-windows-msvc' },
}

function resolveBundledCodexBinary(adapterEntry: string): string | undefined {
  if (!process.versions.electron && !ASAR_SEGMENT.test(adapterEntry)) return undefined
  const target = CODEX_TARGETS[`${process.platform}-${process.arch}`]
  if (target === undefined) return undefined
  let pkgJsonPath: string
  try {
    pkgJsonPath = createRequire(adapterEntry).resolve(`${target.pkg}/package.json`)
  } catch (_missingPlatformPkg: unknown) {
    // Optional platform package unavailable; let codex-acp fall back to its default resolution.
    return undefined
  }
  const binaryName = process.platform === 'win32' ? 'codex.exe' : 'codex'
  const rawPath = join(dirname(pkgJsonPath), 'vendor', target.triple, 'bin', binaryName)
  const unpacked = rawPath.replace(ASAR_SEGMENT, '$1app.asar.unpacked$2')
  if (existsSync(unpacked)) return unpacked
  return existsSync(rawPath) ? rawPath : undefined
}

/** Mesh's Codex driver. Executable overrides must speak ACP. */
export class CodexDriver extends AcpDriver {
  constructor(options?: AcpDriverOptions) {
    const entry = fileURLToPath(import.meta.resolve('@agentclientprotocol/codex-acp'))
    const nativeBinary = resolveBundledCodexBinary(entry)
    super({
      id: 'codex', displayName: 'Codex', executable: 'codex-acp',
      entry,
      ...(nativeBinary === undefined ? {} : { defaultEnv: { CODEX_PATH: nativeBinary } }),
      prefixes: ['OPENAI_', 'CODEX_'], apiKey: 'CODEX_API_KEY', baseUrl: 'OPENAI_BASE_URL', keyMethod: 'api-key',
      login: 'codex login', defaultMode: 'workspace-write',
    }, options)
  }
}

export default CodexDriver
