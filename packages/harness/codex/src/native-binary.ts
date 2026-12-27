/** Resolve the native Codex executable for Electron ASAR layouts. */
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const ASAR_SEGMENT = /([\\/])app\.asar([\\/])/

const CODEX_TARGETS: Readonly<Record<string, { readonly pkg: string; readonly triple: string }>> = {
  'darwin-arm64': { pkg: '@openai/codex-darwin-arm64', triple: 'aarch64-apple-darwin' },
  'darwin-x64': { pkg: '@openai/codex-darwin-x64', triple: 'x86_64-apple-darwin' },
  'linux-arm64': { pkg: '@openai/codex-linux-arm64', triple: 'aarch64-unknown-linux-musl' },
  'linux-x64': { pkg: '@openai/codex-linux-x64', triple: 'x86_64-unknown-linux-musl' },
  'win32-arm64': { pkg: '@openai/codex-win32-arm64', triple: 'aarch64-pc-windows-msvc' },
  'win32-x64': { pkg: '@openai/codex-win32-x64', triple: 'x86_64-pc-windows-msvc' },
}

/**
 * Resolve the platform Codex executable for a codex-acp entry inside an Electron ASAR layout.
 * Platform packages are resolved through codex-acp's own Codex dependency because a hoisted
 * platform package may belong to a different Codex version.
 * @param adapterEntry - absolute path to the installed codex-acp entry module.
 * @returns the native executable path, or undefined when the platform package is unavailable.
 */
export function resolveBundledCodexBinary(adapterEntry: string): string | undefined {
  if (!process.versions.electron && !ASAR_SEGMENT.test(adapterEntry)) return undefined
  const target = CODEX_TARGETS[`${process.platform}-${process.arch}`]
  if (target === undefined) return undefined
  let pkgJsonPath: string
  try {
    const codexPackagePath = createRequire(adapterEntry).resolve('@openai/codex/package.json')
    pkgJsonPath = createRequire(codexPackagePath).resolve(`${target.pkg}/package.json`)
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
