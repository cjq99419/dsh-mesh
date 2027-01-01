import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, DEFAULT_AGENT_FACTORY } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { BrowserUseRegistry } from '@deepseek-ai/dsh-browser-use'
import type { BrowserUseProviderName } from '@deepseek-ai/dsh-browser-use/types'
import type {
  HarnessDriver,
  HarnessEvent,
  HarnessSession,
  HarnessSessionCreate,
  HarnessSessionState,
} from '@deepseek-ai/dsh-harness-interface'
import { HarnessRuntimeService } from '@deepseek-ai/dsh-harness-runtime'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { McpServerRegistration } from '@deepseek-ai/dsh-mcp-manager'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { PersistedSessionDataService } from '@deepseek-ai/dsh-session-data-persisted'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BROWSER_MCP_SERVER_NAME,
  DEFAULT_MESH_BROWSER_CONFIG,
  ManagedChromeManager,
  MeshService,
  buildBrowserCapabilityNote,
  buildBrowserMcpLaunch,
  buildChromeDevtoolsMcpArgs,
  normalizeBrowserConfig,
  normalizeBrowserNavigationUrl,
  registerStandardBrowserMcp,
  resolveChromeDevtoolsMcpEntry,
  resolveChromeExecutable,
  resolveNodeExecutable,
} from '../src/index.ts'

const cleanupFns: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()
    await fn?.()
  }
})

function makeFakeDriver(id: string, displayName: string): {
  driver: HarnessDriver
  created: HarnessSessionCreate[]
} {
  const created: HarnessSessionCreate[] = []
  let seq = 0

  const makeSession = (state: HarnessSessionState): HarnessSession => ({
    sessionId: state.driverSessionId ?? `${id}-s-${String(++seq)}`,
    state,
    async *send(input): AsyncIterable<HarnessEvent> {
      const now = Date.now()
      yield { type: 'turn/started', protocolVersion: 1, time: now, turnId: input.turnId }
      yield { type: 'message/delta', protocolVersion: 1, time: now, turnId: input.turnId, messageId: `m-${input.turnId}`, block: 'text', delta: 'ok' }
      yield { type: 'turn/ended', protocolVersion: 1, time: now, turnId: input.turnId, reason: 'completed' }
    },
    approve: async () => {},
    selectModel: async () => {},
    setPermissionMode: async () => {},
    interrupt: async () => {},
    close: async () => {},
  })

  const driver: HarnessDriver = {
    id,
    displayName,
    capabilities: {
      prompt: true,
      tools: true,
      approvals: true,
      permissions: true,
      models: true,
      commands: false,
      skills: false,
      title: false,
      reasoning: true,
      usage: true,
      resume: true,
      partialMessages: true,
      mcp: true,
      subagents: false,
    },
    diagnose: async () => ({ status: 'ready', authenticated: true }),
    models: async () => ({ models: [{ id: `${id}-default`, name: displayName, default: true }], default: { model: `${id}-default` } }),
    create: async (input) => {
      created.push(input)
      return makeSession({ driverSessionId: `${id}-thread-${String(++seq)}`, cwd: input.cwd })
    },
    resume: async input => makeSession(input.state),
  }

  return { driver, created }
}

function provideTypertStub(ctx: Context): void {
  ctx.provide('typert', {
    register: () => () => {},
    registerMethod: () => () => {},
    registerService: () => () => {},
  } as never)
}

async function createMeshTestHost(options?: {
  withMcpManager?: boolean
  withBrowserUse?: boolean
}): Promise<{
  ctx: Context
  codex: ReturnType<typeof makeFakeDriver>
  mcpRegister: ReturnType<typeof vi.fn<(name: string, entry: McpServerRegistration) => () => void>>
  mcpDisposers: Array<ReturnType<typeof vi.fn<() => void>>>
}> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mesh-browser-'))
  const ctx = new Context()
  const codex = makeFakeDriver('codex', 'Codex')
  const mcpDisposers: Array<ReturnType<typeof vi.fn<() => void>>> = []
  const mcpRegister = vi.fn<(name: string, entry: McpServerRegistration) => () => void>(() => {
    const disposer = vi.fn<() => void>()
    mcpDisposers.push(disposer)
    return disposer
  })

  provideTypertStub(ctx)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'mock', model: 'mock-default' }),
  } as never)
  ctx.provide('workspaceRegistry', {
    get archivedSessionIds() { return [] },
    list: () => [],
  } as never)
  if (options?.withMcpManager === true) {
    ctx.provide('mcpManager', { register: mcpRegister } as never)
  }
  if (options?.withBrowserUse === true) {
    await ctx.plugin(BrowserUseRegistry)
  }
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(HarnessRuntimeService, { drivers: [codex.driver] })
  await ctx.plugin(MeshService, { runtimeDir: join(dir, 'runtime'), worktreePoolDir: join(dir, 'wt') })

  ctx.agents.registerFactory(DEFAULT_AGENT_FACTORY, {
    start: async () => { throw new Error('unused in browser test') },
  })

  cleanupFns.push(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  return { ctx, codex, mcpRegister, mcpDisposers }
}

describe('built-in Chrome DevTools MCP browser capability', () => {
  it('resolves the pinned chrome-devtools-mcp CLI and builds sidebar/launch/attach args', () => {
    const cli = resolveChromeDevtoolsMcpEntry()
    expect(existsSync(cli)).toBe(true)

    expect(buildChromeDevtoolsMcpArgs(cli, DEFAULT_MESH_BROWSER_CONFIG, {
      sidebarProxyUrl: 'http://127.0.0.1:43210',
    })).toEqual([
      cli,
      '--no-usage-statistics',
      '--browser-url',
      'http://127.0.0.1:43210',
    ])

    expect(buildChromeDevtoolsMcpArgs(cli, DEFAULT_MESH_BROWSER_CONFIG)).toEqual([
      cli,
      '--no-usage-statistics',
      '--isolated',
      '--headless=true',
    ])

    expect(buildChromeDevtoolsMcpArgs(cli, {
      enabled: true,
      mode: 'launch',
      headless: false,
    })).toEqual([
      cli,
      '--no-usage-statistics',
      '--isolated',
      '--headless=false',
    ])

    expect(buildChromeDevtoolsMcpArgs(cli, {
      enabled: true,
      mode: 'launch',
      headless: true,
      executablePath: '/custom/chrome',
    })).toEqual([
      cli,
      '--no-usage-statistics',
      '--isolated',
      '--headless=true',
      '--executable-path',
      '/custom/chrome',
    ])

    expect(buildChromeDevtoolsMcpArgs(cli, {
      enabled: true,
      mode: 'attach',
      headless: false,
      endpoint: 'http://127.0.0.1:9222',
    })).toEqual([
      cli,
      '--no-usage-statistics',
      '--browser-url',
      'http://127.0.0.1:9222',
    ])

    expect(buildChromeDevtoolsMcpArgs(cli, {
      enabled: true,
      mode: 'attach',
      headless: false,
      endpoint: 'wss://chrome.example/devtools/browser/1',
    })).toEqual([
      cli,
      '--no-usage-statistics',
      '--ws-endpoint',
      'wss://chrome.example/devtools/browser/1',
    ])
  })

  it('rejects invalid or missing attach endpoints loudly', () => {
    expect(() => normalizeBrowserConfig(DEFAULT_MESH_BROWSER_CONFIG, {
      enabled: true,
      mode: 'attach',
    })).toThrow('Attach mode requires')

    expect(() => normalizeBrowserConfig(DEFAULT_MESH_BROWSER_CONFIG, {
      enabled: true,
      mode: 'attach',
      endpoint: 'http://127.0.0.1:9222 trailing',
    })).toThrow('without whitespace')

    expect(() => normalizeBrowserConfig(DEFAULT_MESH_BROWSER_CONFIG, {
      enabled: true,
      mode: 'attach',
      endpoint: 'file:///etc/passwd',
    })).toThrow('http, https, ws, or wss')

    // Disabling browser allows saving mode=attach without an endpoint yet.
    const disabled = normalizeBrowserConfig(DEFAULT_MESH_BROWSER_CONFIG, {
      enabled: false,
      mode: 'attach',
    })
    expect(disabled.enabled).toBe(false)
    expect(buildBrowserMcpLaunch(disabled)).toBeUndefined()
    expect(buildBrowserCapabilityNote(disabled)).toBeUndefined()
  })

  it('injects chrome-devtools-mcp into Codex sessions independently of mesh.enabled and updates live on saveConfig', async () => {
    const { ctx, codex } = await createMeshTestHost()
    const cfg = await ctx.harnessMesh.getConfig()
    expect(cfg.browser).toEqual(DEFAULT_MESH_BROWSER_CONFIG)

    // Launch a Codex session with defaults (sidebar mode): injects dshm + loopback --browser-url proxy.
    const h1 = await ctx.agents.create({ factory: 'codex', meta: { cwd: process.cwd() } })
    h1.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'open page' }], source: { kind: 'user' } }))
    await h1.agent.whenIdle()
    await h1.dispose()

    const firstArgs = codex.created[0]?.mcpServers?.[BROWSER_MCP_SERVER_NAME]?.args?.slice(1) ?? []
    expect(firstArgs[0]).toBe('--no-usage-statistics')
    expect(firstArgs[1]).toBe('--browser-url')
    expect(firstArgs[2]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u)
    expect(codex.created[0]?.instructionsAppend).toContain('[DSH Browser]')
    expect(codex.created[0]?.mcpServers?.['dshm']).toBeDefined()

    // Disable Mesh delegation while keeping browser enabled and switching to headless launch.
    await ctx.harnessMesh.saveConfig({
      enabled: false,
      browser: { enabled: true, mode: 'launch', headless: true },
    })
    const h2 = await ctx.agents.create({ factory: 'codex', meta: { cwd: process.cwd() } })
    h2.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'headless check' }], source: { kind: 'user' } }))
    await h2.agent.whenIdle()
    await h2.dispose()

    expect(codex.created[1]?.mcpServers?.['dshm']).toBeUndefined()
    expect(codex.created[1]?.mcpServers?.[BROWSER_MCP_SERVER_NAME]?.args?.slice(1)).toEqual([
      '--no-usage-statistics',
      '--isolated',
      '--headless=true',
    ])

    // Disable browser: external sessions no longer receive chrome-devtools-mcp.
    await ctx.harnessMesh.saveConfig({ browser: { enabled: false } })
    const h3 = await ctx.agents.create({ factory: 'codex', meta: { cwd: process.cwd() } })
    h3.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'no browser' }], source: { kind: 'user' } }))
    await h3.agent.whenIdle()
    await h3.dispose()

    expect(codex.created[2]?.mcpServers?.[BROWSER_MCP_SERVER_NAME]).toBeUndefined()
  })

  it('registers chrome-devtools-mcp on mcpManager for DSH Standard and hot-reloads on saveConfig', async () => {
    const { ctx, mcpRegister, mcpDisposers } = await createMeshTestHost({ withMcpManager: true })

    expect(mcpRegister).toHaveBeenCalledTimes(1)
    expect(mcpRegister.mock.calls[0]?.[0]).toBe(BROWSER_MCP_SERVER_NAME)
    const firstEntry = mcpRegister.mock.calls[0]?.[1]
    expect(firstEntry?.transport).toBe('stdio')
    if (firstEntry?.transport === 'stdio') {
      expect(firstEntry.args?.[1]).toBe('--no-usage-statistics')
      expect(firstEntry.args?.[2]).toBe('--browser-url')
      expect(firstEntry.args?.[3]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u)
    }

    // Switching to attach mode disposes previous registration and mounts updated args.
    await ctx.harnessMesh.saveConfig({
      browser: { mode: 'attach', endpoint: 'http://127.0.0.1:9222' },
    })
    expect(mcpDisposers[0]).toHaveBeenCalledTimes(1)
    expect(mcpRegister).toHaveBeenCalledTimes(2)
    const secondEntry = mcpRegister.mock.calls[1]?.[1]
    if (secondEntry?.transport === 'stdio') {
      expect(secondEntry.args?.slice(1)).toEqual(['--no-usage-statistics', '--browser-url', 'http://127.0.0.1:9222'])
    }

    // Disabling browser unregisters from mcpManager.
    await ctx.harnessMesh.saveConfig({ browser: { enabled: false } })
    expect(mcpDisposers[1]).toHaveBeenCalledTimes(1)
    expect(mcpRegister).toHaveBeenCalledTimes(2)
  })

  it('defers to an explicit ctx.browserUse provider instead of registering a duplicate server', async () => {
    const ctx = new Context()
    const mcpRegister = vi.fn<(name: string, entry: McpServerRegistration) => () => void>(() => () => {})
    ctx.provide('mcpManager', { register: mcpRegister } as never)
    await ctx.plugin(BrowserUseRegistry)
    cleanupFns.push(() => ctx.fiber.dispose())

    const releaseProvider = ctx.browserUse.register(brandString<BrowserUseProviderName>('playwright-mcp'))
    const bridge = registerStandardBrowserMcp(ctx, () => DEFAULT_MESH_BROWSER_CONFIG)
    expect(mcpRegister).not.toHaveBeenCalled()

    await releaseProvider()
    bridge.sync()
    expect(mcpRegister).toHaveBeenCalledTimes(1)
    bridge.dispose()
  })

  it('launches the real chrome-devtools-mcp stdio server and serves initialize + tools/list', async () => {
    const launch = buildBrowserMcpLaunch(DEFAULT_MESH_BROWSER_CONFIG)
    expect(launch).toBeDefined()
    if (launch === undefined) return

    const child = spawn(launch.command, [...(launch.args ?? [])], {
      env: { ...process.env, ...(launch.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const responses: Array<Record<string, unknown>> = []
    let buffer = ''
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill()
        reject(new Error('chrome-devtools-mcp stdio handshake timed out'))
      }, 10_000)

      child.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8')
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (line.trim() === '') continue
          let parsed: Record<string, unknown> | undefined
          try {
            parsed = JSON.parse(line) as Record<string, unknown>
          } catch (_nonJsonLine: unknown) {
            // Ignore non-JSON stdout noise if any.
          }
          if (parsed === undefined) continue
          responses.push(parsed)
          if (parsed['id'] === 1) {
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`)
          } else if (parsed['id'] === 2) {
            clearTimeout(timer)
            resolve()
          }
        }
      })
    })

    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mesh-test', version: '1.0' } },
    })}\n`)

    try {
      await done
    } finally {
      child.kill()
    }

    const listResp = responses.find(r => r['id'] === 2) as { result?: { tools?: Array<{ name: string }> } } | undefined
    const toolNames = (listResp?.result?.tools ?? []).map(t => t.name)
    expect(toolNames).toContain('navigate_page')
    expect(toolNames).toContain('take_screenshot')
    expect(toolNames).toContain('click')
  }, 15_000)

  it('defaults browser config safely when loading legacy persisted config without browser field', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mesh-legacy-'))
    const ctx = new Context()
    const codex = makeFakeDriver('codex', 'Codex')
    const tables = new Map<string, Map<string, Record<string, unknown>>>([
      ['config', new Map([['mesh', {
        enabled: true,
        maxActiveWorkers: 4,
        maxDepth: 1,
        idleReleaseSeconds: 30,
        sidebarLayout: 'nested',
      }]])],
    ])
    ctx.provide('storageDomain', {
      open: async () => ({
        table: (tableName: string) => {
          let map = tables.get(tableName)
          if (map === undefined) {
            map = new Map<string, Record<string, unknown>>()
            tables.set(tableName, map)
          }
          return {
            entries: () => map.entries(),
            get: (key: string) => map.get(key),
            has: (key: string) => map.has(key),
            put: async (key: string, value: Record<string, unknown>) => { map.set(key, value) },
            delete: async (key: string) => { map.delete(key) },
          }
        },
        close: async () => {},
      }),
    } as never)
    provideTypertStub(ctx)
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock-default' }),
    } as never)
    ctx.provide('workspaceRegistry', {
      get archivedSessionIds() { return [] },
      list: () => [],
    } as never)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(HarnessRuntimeService, { drivers: [codex.driver] })
    await ctx.plugin(MeshService, { runtimeDir: join(dir, 'runtime'), worktreePoolDir: join(dir, 'wt') })
    cleanupFns.push(async () => {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    })

    const cfg = await ctx.harnessMesh.getConfig()
    expect(cfg.maxActiveWorkers).toBe(4)
    expect(cfg.sidebarLayout).toBe('nested')
    expect(cfg.browser).toEqual(DEFAULT_MESH_BROWSER_CONFIG)
  })

  it('normalizes navigation URLs and rejects unsafe schemes', () => {
    expect(normalizeBrowserNavigationUrl('example.com')).toBe('https://example.com/')
    expect(normalizeBrowserNavigationUrl('localhost:3080/test')).toBe('http://localhost:3080/test')
    expect(normalizeBrowserNavigationUrl('http://127.0.0.1:8080/a')).toBe('http://127.0.0.1:8080/a')
    expect(() => normalizeBrowserNavigationUrl('')).toThrow('URL cannot be empty')
    expect(() => normalizeBrowserNavigationUrl('javascript:alert(1)')).toThrow('Only http:// and https://')
    expect(() => normalizeBrowserNavigationUrl('file:///etc/passwd')).toThrow('Only http:// and https://')
  })

  it('assigns distinct synchronous loopback proxy URLs per session without launching Chrome eagerly', async () => {
    const manager = new ManagedChromeManager({ readConfig: () => DEFAULT_MESH_BROWSER_CONFIG })
    await manager.start()
    cleanupFns.push(() => manager.disposeAll())

    const urlA = manager.claimProxyUrlSync('session-a')
    const urlB = manager.claimProxyUrlSync('session-b')
    expect(urlA).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u)
    expect(urlB).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u)
    expect(urlA).not.toBe(urlB)
    expect(manager.claimProxyUrlSync('session-a')).toBe(urlA)
  })

  it('lazily launches headless Chrome on proxy hit, streams a live JPEG frame, navigates, and stops cleanly', async () => {
    let chromeExe: string | undefined
    try {
      chromeExe = resolveChromeExecutable()
    } catch (_missingChrome: unknown) {
      // Skip live Chrome integration check when no local Chrome/Chromium is installed.
    }
    if (chromeExe === undefined) return

    const pageServer = createServer((_req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end('<!doctype html><html><head><title>Mesh Live Test</title></head><body><h1>Hello Mesh</h1><input id="q" /></body></html>')
    })
    await new Promise<void>((resolve) => { pageServer.listen(0, '127.0.0.1', () => { resolve() }) })
    cleanupFns.push(() => new Promise<void>((resolve) => { pageServer.close(() => { resolve() }) }))
    const pageAddr = pageServer.address()
    if (pageAddr === null || typeof pageAddr === 'string') return
    const testPageUrl = `http://127.0.0.1:${String(pageAddr.port)}/`

    const manager = new ManagedChromeManager({ readConfig: () => DEFAULT_MESH_BROWSER_CONFIG })
    await manager.start()
    cleanupFns.push(() => manager.disposeAll())

    const sessionId = brandString<SessionId>('session-live-chrome')
    const proxyUrl = manager.claimProxyUrlSync(sessionId)
    expect(proxyUrl).toBeDefined()
    if (proxyUrl === undefined) return

    const activityAbort = new AbortController()
    const activities: Array<{ sessionId: string; active: boolean }> = []
    const activityTask = (async () => {
      for await (const ev of manager.observeActivity(activityAbort.signal)) {
        activities.push({ sessionId: ev.sessionId, active: ev.active })
        if (ev.active) break
      }
    })()

    // Trigger lazy Chrome launch just like `chrome-devtools-mcp --browser-url` does on first tool call.
    const versionRes = await fetch(`${proxyUrl}/json/version`)
    expect(versionRes.ok).toBe(true)
    const versionJson = await versionRes.json() as { webSocketDebuggerUrl?: string }
    expect(versionJson.webSocketDebuggerUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\//u)

    await activityTask
    activityAbort.abort()
    expect(activities).toEqual([{ sessionId, active: true }])

    // Subscribe to live screencast frames and navigate to the local test page.
    const frameAbort = new AbortController()
    let receivedFrame: string | undefined
    const frameTask = (async () => {
      for await (const frame of manager.observeFrames(sessionId, sessionId, frameAbort.signal)) {
        if (frame.frameBase64 !== undefined && frame.frameBase64.length > 100) {
          receivedFrame = frame.frameBase64
          break
        }
      }
    })()

    const navSnapshot = await manager.performAction(sessionId, sessionId, { kind: 'navigate', url: testPageUrl })
    expect(navSnapshot.url).toBe(testPageUrl)

    await frameTask
    frameAbort.abort()
    expect(receivedFrame).toBeDefined()

    // Stop cleanly and verify status returns to idle.
    const stopped = await manager.performAction(sessionId, sessionId, { kind: 'stop' })
    expect(stopped.status).toBe('idle')
  }, 25_000)

  it('prefers bundled Node or LSUIElement Electron Helper on macOS to avoid Dock exec icons', () => {
    const devMain = '/work/Harness Dev.app/Contents/MacOS/Electron'
    const devHelper = '/work/Harness Dev.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper'
    expect(resolveNodeExecutable({
      platform: 'darwin',
      env: { DSH_DESKTOP_NODE_EXECUTABLE: devMain },
      execPath: devMain,
      isElectron: true,
      fileExists: path => path === devMain || path === devHelper,
    })).toEqual({ nodeExe: devHelper, needsElectronAsNode: true })

    const pkgMain = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
    const pkgHelper = '/Applications/DeepSeek Harness.app/Contents/Frameworks/DeepSeek Harness Helper.app/Contents/MacOS/DeepSeek Harness Helper'
    const pkgNode = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node'
    expect(resolveNodeExecutable({
      platform: 'darwin',
      env: { DSH_DESKTOP_NODE_EXECUTABLE: pkgMain },
      execPath: pkgMain,
      isElectron: true,
      fileExists: path => path === pkgMain || path === pkgHelper || path === pkgNode,
    })).toEqual({ nodeExe: pkgNode, needsElectronAsNode: false })

    expect(resolveNodeExecutable({
      platform: 'darwin',
      env: { DSH_DESKTOP_NODE_EXECUTABLE: pkgMain },
      execPath: pkgMain,
      isElectron: true,
      fileExists: path => path === pkgMain || path === pkgHelper,
    })).toEqual({ nodeExe: pkgHelper, needsElectronAsNode: true })

    // Explicit DSH_NODE_EXECUTABLE always takes precedence without ELECTRON_RUN_AS_NODE.
    expect(resolveNodeExecutable({
      platform: 'darwin',
      env: { DSH_NODE_EXECUTABLE: '/opt/node/bin/node', DSH_DESKTOP_NODE_EXECUTABLE: devMain },
      execPath: devMain,
      isElectron: true,
      fileExists: () => true,
    })).toEqual({ nodeExe: '/opt/node/bin/node', needsElectronAsNode: false })
  })
})
