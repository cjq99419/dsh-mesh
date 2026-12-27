/** Regression: Electron native Codex resolution must follow codex-acp's own Codex dependency. */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { resolveBundledCodexBinary } from '../src/native-binary.ts'

const TARGETS: Readonly<Record<string, { readonly pkg: string; readonly triple: string }>> = {
  'darwin-arm64': { pkg: '@openai/codex-darwin-arm64', triple: 'aarch64-apple-darwin' },
  'darwin-x64': { pkg: '@openai/codex-darwin-x64', triple: 'x86_64-apple-darwin' },
  'linux-arm64': { pkg: '@openai/codex-linux-arm64', triple: 'aarch64-unknown-linux-musl' },
  'linux-x64': { pkg: '@openai/codex-linux-x64', triple: 'x86_64-unknown-linux-musl' },
  'win32-arm64': { pkg: '@openai/codex-win32-arm64', triple: 'aarch64-pc-windows-msvc' },
  'win32-x64': { pkg: '@openai/codex-win32-x64', triple: 'x86_64-pc-windows-msvc' },
}

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(value)}\n`)
}

async function writeBinary(dir: string, triple: string): Promise<string> {
  const path = join(dir, 'vendor', triple, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, '')
  return path
}

it('resolves the platform package from codex-acp\'s own Codex dependency, not a hoisted copy', async () => {
  const target = TARGETS[`${process.platform}-${process.arch}`]
  if (target === undefined) return
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-binary-'))
  roots.push(root)
  const asar = join(root, 'app.asar')
  const adapterEntry = join(asar, 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js')
  await writeJson(join(asar, 'node_modules', '@agentclientprotocol', 'codex-acp', 'package.json'), {
    name: '@agentclientprotocol/codex-acp', version: '2.18.0',
  })

  // codex-acp owns @openai/codex 0.180.0, whose platform package carries its vendor directory.
  const codexDir = join(asar, 'node_modules', '@agentclientprotocol', 'codex-acp', 'node_modules', '@openai', 'codex')
  await writeJson(join(codexDir, 'package.json'), { name: '@openai/codex', version: '0.180.0' })
  const ownedPlatform = join(codexDir, 'node_modules', ...target.pkg.split('/'))
  await writeJson(join(ownedPlatform, 'package.json'), { name: target.pkg, version: '0.180.0' })
  const expected = await writeBinary(ownedPlatform, target.triple)

  // Another package hoisted a different Codex version to the shared node_modules root.
  const hoistedPlatform = join(asar, 'node_modules', ...target.pkg.split('/'))
  await writeJson(join(hoistedPlatform, 'package.json'), { name: target.pkg, version: '0.153.4' })
  await writeBinary(hoistedPlatform, target.triple)

  expect(resolveBundledCodexBinary(adapterEntry)).toBe(await realpath(expected))
})
