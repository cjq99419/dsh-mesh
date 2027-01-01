/**
 * Built-in Chrome DevTools MCP browser capability shared across all engines.
 *
 * Supplies stdio MCP launch descriptors for external ACP harnesses (Codex,
 * Claude Code, Antigravity) via `HarnessRuntimeService` and dynamically
 * registers the same server on `ctx.mcpManager` for DSH Standard sessions.
 *
 * @module @deepseek-ai/dsh-harness-mesh/browser
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-browser-use'
import type { HarnessMcpServerConfig } from '@deepseek-ai/dsh-harness-interface'
import type {} from '@deepseek-ai/dsh-mcp-manager'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { fileURLToPath } from 'node:url'
import { resolveNodeExecutable } from './socket-server.ts'
import type { MeshBrowserConfig, MeshBrowserConfigUpdate, MeshBrowserMode } from './types.ts'

/** Stable MCP server namespace matching `@deepseek-ai/dsh-experimental-browser-use-chrome-devtools-mcp`. */
export const BROWSER_MCP_SERVER_NAME = 'chrome-devtools-mcp'

/** Default built-in browser automation settings (embedded headless sidebar browser). */
export const DEFAULT_MESH_BROWSER_CONFIG: MeshBrowserConfig = {
  enabled: true,
  mode: 'sidebar',
  headless: false,
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Validate a Chrome DevTools debugging endpoint URL (`http(s)://...` or `ws(s)://...`).
 * @param raw - User-supplied endpoint string.
 * @returns Trimmed valid URL string.
 * @throws {RemoteError} When the endpoint is not a valid HTTP(S) or WS(S) URL without whitespace.
 */
export function validateBrowserEndpoint(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '' || /\s/u.test(trimmed)) {
    throw new RemoteError('mesh/invalid-request', 'Browser endpoint must be a valid HTTP(S) or WS(S) URL without whitespace.', {
      reason: 'invalid_browser_endpoint',
    })
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new RemoteError('mesh/invalid-request', 'Browser endpoint must be a valid HTTP(S) or WS(S) URL.', {
      reason: 'invalid_browser_endpoint',
    })
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
    throw new RemoteError('mesh/invalid-request', 'Browser endpoint must use http, https, ws, or wss.', {
      reason: 'invalid_browser_endpoint',
    })
  }
  return trimmed
}

/**
 * Validate and merge a partial browser settings update against the current configuration.
 * @param prev - Current browser configuration.
 * @param update - Partial update from Settings.
 * @returns Validated merged browser configuration.
 */
export function normalizeBrowserConfig(
  prev: MeshBrowserConfig,
  update?: MeshBrowserConfigUpdate,
): MeshBrowserConfig {
  if (update === undefined) return prev
  const enabled = update.enabled ?? prev.enabled
  const mode: MeshBrowserMode = update.mode ?? prev.mode
  const headless = update.headless ?? prev.headless
  const executablePath = update.executablePath !== undefined
    ? normalizeOptionalString(update.executablePath)
    : prev.executablePath
  const rawEndpoint = update.endpoint !== undefined
    ? normalizeOptionalString(update.endpoint)
    : prev.endpoint

  const endpoint = rawEndpoint === undefined ? undefined : validateBrowserEndpoint(rawEndpoint)
  if (enabled && mode === 'attach' && endpoint === undefined) {
    throw new RemoteError(
      'mesh/invalid-request',
      'Attach mode requires a Chrome debugging endpoint URL (for example http://127.0.0.1:9222).',
      { reason: 'missing_browser_endpoint' },
    )
  }

  return {
    enabled,
    mode,
    headless,
    ...(executablePath === undefined ? {} : { executablePath }),
    ...(endpoint === undefined ? {} : { endpoint }),
  }
}

/**
 * Resolve the installed `chrome-devtools-mcp` CLI entry script path.
 * @returns Absolute filesystem path to the pinned `chrome-devtools-mcp` entrypoint.
 */
export function resolveChromeDevtoolsMcpEntry(): string {
  return fileURLToPath(import.meta.resolve('chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js'))
}

/** Options customizing how a session binds to a managed Chrome proxy URL. */
export interface BrowserMcpLaunchOptions {
  /** Loopback proxy URL managed by {@link ManagedChromeManager} when `mode === 'sidebar'`. */
  readonly sidebarProxyUrl?: string
}

/**
 * Build CLI arguments for the pinned `chrome-devtools-mcp` stdio server.
 * @param cliPath - Absolute path to the `chrome-devtools-mcp` entrypoint.
 * @param config - Validated browser configuration.
 * @param options - Optional managed sidebar proxy URL.
 * @returns Argument array passed directly to Node without shell interpolation.
 */
export function buildChromeDevtoolsMcpArgs(
  cliPath: string,
  config: MeshBrowserConfig,
  options?: BrowserMcpLaunchOptions,
): string[] {
  const args = [cliPath, '--no-usage-statistics']
  if (config.mode === 'sidebar') {
    if (options?.sidebarProxyUrl !== undefined && options.sidebarProxyUrl.trim() !== '') {
      args.push('--browser-url', options.sidebarProxyUrl.trim())
      return args
    }
    args.push('--isolated', '--headless=true')
    if (config.executablePath !== undefined && config.executablePath.trim() !== '') {
      args.push('--executable-path', config.executablePath.trim())
    }
    return args
  }
  if (config.mode === 'attach') {
    if (config.endpoint === undefined) {
      throw new RemoteError(
        'mesh/invalid-request',
        'Attach mode requires a Chrome debugging endpoint URL.',
        { reason: 'missing_browser_endpoint' },
      )
    }
    const endpoint = validateBrowserEndpoint(config.endpoint)
    args.push(/^wss?:/u.test(endpoint) ? '--ws-endpoint' : '--browser-url', endpoint)
    return args
  }
  args.push('--isolated', `--headless=${String(config.headless)}`)
  if (config.executablePath !== undefined && config.executablePath.trim() !== '') {
    args.push('--executable-path', config.executablePath.trim())
  }
  return args
}

/**
 * Build the stdio MCP server launch descriptor for external ACP harnesses.
 * @param config - Active browser configuration.
 * @param options - Optional managed sidebar proxy URL.
 * @returns Stdio MCP server configuration, or `undefined` when disabled or incomplete.
 */
export function buildBrowserMcpLaunch(
  config: MeshBrowserConfig,
  options?: BrowserMcpLaunchOptions,
): HarnessMcpServerConfig | undefined {
  if (!config.enabled) return undefined
  if (config.mode === 'attach' && config.endpoint === undefined) return undefined
  const cliPath = resolveChromeDevtoolsMcpEntry()
  const args = buildChromeDevtoolsMcpArgs(cliPath, config, options)
  const { nodeExe, needsElectronAsNode } = resolveNodeExecutable()
  return {
    command: nodeExe,
    args,
    ...(needsElectronAsNode ? { env: { ELECTRON_RUN_AS_NODE: '1' } } : {}),
  }
}

/**
 * Format a compact prompt addendum advertising the built-in browser MCP server to external harnesses.
 * @param config - Active browser configuration.
 * @returns One-line guidance string, or `undefined` when disabled.
 */
export function buildBrowserCapabilityNote(config: MeshBrowserConfig): string | undefined {
  if (!config.enabled) return undefined
  let modeNote: string
  if (config.mode === 'sidebar') {
    modeNote = 'running an isolated headless Chrome streamed live into DSH right-sidebar Agent Browser tab'
  } else if (config.mode === 'attach') {
    modeNote = 'attached to the configured Chrome debugging endpoint'
  } else if (config.headless) {
    modeNote = 'launching an isolated headless Chrome instance on demand'
  } else {
    modeNote = 'launching an isolated Chrome window on demand'
  }
  return `[DSH Browser] Browser automation and DevTools inspection are available via the \`${BROWSER_MCP_SERVER_NAME}\` MCP server (${modeNote}).`
}

/** Lifecycle handle synchronizing the built-in browser MCP server with `ctx.mcpManager` for DSH Standard. */
export interface StandardBrowserMcpBridge {
  /** Reconcile the `mcpManager` registration with the latest browser configuration. */
  sync(): void
  /** Unregister the managed server and detach Cordis listeners. */
  dispose(): void
}

function browserSignature(config: MeshBrowserConfig, sidebarProxyUrl?: string): string {
  return JSON.stringify([
    config.enabled,
    config.mode,
    config.headless,
    config.executablePath ?? '',
    config.endpoint ?? '',
    sidebarProxyUrl ?? '',
  ])
}

/**
 * Synchronize the built-in Chrome DevTools MCP server with `ctx.mcpManager`
 * whenever `mcpManager` is mounted, giving DSH Standard sessions the same
 * browser automation capability without duplicating external-driver processes.
 *
 * Defers to any explicit `ctx.browserUse` provider or user-configured server
 * sharing the `chrome-devtools-mcp` name.
 *
 * @param ctx - Host Cordis context.
 * @param readConfig - Reader returning the current {@link MeshBrowserConfig}.
 * @param readSidebarProxyUrl - Optional reader returning the managed loopback proxy URL for `sidebar` mode.
 * @returns Bridge handle supporting live config resync and teardown.
 */
export function registerStandardBrowserMcp(
  ctx: Context,
  readConfig: () => MeshBrowserConfig,
  readSidebarProxyUrl?: () => string | undefined,
): StandardBrowserMcpBridge {
  let disposed = false
  let activeDispose: (() => void) | undefined
  let activeSignature: string | undefined
  let currentManager: Context['mcpManager'] | undefined

  const unregisterCurrent = (): void => {
    const release = activeDispose
    activeDispose = undefined
    activeSignature = undefined
    release?.()
  }

  const sync = (): void => {
    if (disposed) return
    const manager = currentManager
    if (manager === undefined) {
      unregisterCurrent()
      return
    }
    const config = readConfig()
    if (!config.enabled) {
      unregisterCurrent()
      return
    }
    // Respect any standalone browser-use provider explicitly mounted by the user.
    const explicitProvider = ctx.get('browserUse')?.providerName
    if (explicitProvider !== undefined) {
      unregisterCurrent()
      return
    }
    const sidebarProxyUrl = config.mode === 'sidebar' ? readSidebarProxyUrl?.() : undefined
    const nextSignature = browserSignature(config, sidebarProxyUrl)
    if (activeDispose !== undefined && activeSignature === nextSignature) {
      return
    }
    unregisterCurrent()
    let launch: HarnessMcpServerConfig | undefined
    try {
      launch = buildBrowserMcpLaunch(
        config,
        sidebarProxyUrl === undefined ? undefined : { sidebarProxyUrl },
      )
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error)
      ctx.logger.warn(`harness-mesh: failed to resolve built-in browser MCP launch config: ${detail}`)
      return
    }
    if (launch === undefined) return
    try {
      activeDispose = manager.register(BROWSER_MCP_SERVER_NAME, {
        transport: 'stdio',
        command: launch.command,
        args: [...(launch.args ?? [])],
        ...(launch.env === undefined ? {} : { env: { ...launch.env } }),
      })
      activeSignature = nextSignature
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error)
      ctx.logger.warn(`harness-mesh: skipped registering built-in browser MCP on mcpManager: ${detail}`)
    }
  }

  const managerFork = ctx.inject(['mcpManager'], (managerCtx) => {
    currentManager = managerCtx.mcpManager
    sync()
    managerCtx.effect(() => () => {
      if (currentManager === managerCtx.mcpManager) {
        currentManager = undefined
        unregisterCurrent()
      }
    }, 'harnessMesh: detach standard browser MCP bridge')
  })

  return {
    sync,
    dispose() {
      disposed = true
      unregisterCurrent()
      currentManager = undefined
      void managerFork.dispose()
    },
  }
}
