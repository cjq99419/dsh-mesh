/**
 * Managed headless Chrome lifecycle, lazy loopback CDP proxy, and interactive
 * CDP screencast bridge for the DSH Mesh right-Sidebar Agent Browser tab.
 *
 * Each external Session receives an isolated loopback proxy port (`127.0.0.1:0`)
 * passed to `chrome-devtools-mcp --browser-url`. Chrome launches lazily only
 * when an agent first calls a browser tool or when the user opens and starts
 * the right-Sidebar Agent Browser tab.
 *
 * @module @deepseek-ai/dsh-harness-mesh/browser-manager
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type {
  MeshBrowserActionRequest,
  MeshBrowserActivityEvent,
  MeshBrowserConfig,
  MeshBrowserFrameEvent,
} from './types.ts'

/** Shared owner key for DSH Standard sessions using the managed `mcpManager` browser server. */
export const STANDARD_BROWSER_OWNER = 'standard'

const DEFAULT_VIEWPORT_WIDTH = 1280
const DEFAULT_VIEWPORT_HEIGHT = 800
const CHROME_LAUNCH_TIMEOUT_MS = 15_000
const TARGET_POLL_INTERVAL_MS = 1_200
const CDP_COMMAND_TIMEOUT_MS = 10_000

const SPECIAL_KEY_CODES: Readonly<Record<string, { readonly code: string; readonly keyCode: number; readonly text?: string }>> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Delete: { code: 'Delete', keyCode: 46 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  ' ': { code: 'Space', keyCode: 32, text: ' ' },
}

interface CdpTargetInfo {
  readonly id: string
  readonly type: string
  readonly title?: string
  readonly url?: string
  readonly webSocketDebuggerUrl?: string
}

interface AbortableSubscriber {
  waiter?: (() => void) | undefined
  closed: boolean
}

function closeWaiter(sub: AbortableSubscriber): void {
  sub.closed = true
  sub.waiter?.()
  sub.waiter = undefined
}

interface FrameSubscriber extends AbortableSubscriber {
  readonly sessionId: SessionId
  pending?: MeshBrowserFrameEvent | undefined
}

interface ActivitySubscriber extends AbortableSubscriber {
  readonly queue: MeshBrowserActivityEvent[]
}

/**
 * Normalize a user-entered navigation URL from the right-Sidebar address bar.
 * Prepends `http://` for loopback hosts and `https://` for other bare hosts,
 * rejecting non-HTTP(S) schemes such as `file:` or `javascript:`.
 * @param raw - Raw address bar text.
 * @returns Normalized HTTP(S) URL string.
 */
export function normalizeBrowserNavigationUrl(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') {
    throw new RemoteError('mesh/invalid-request', 'URL cannot be empty.', { reason: 'empty_url' })
  }
  let candidate = trimmed
  const isBareLoopback = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|$)/iu.test(candidate)
  if (isBareLoopback) {
    candidate = `http://${candidate}`
  } else if (!/^[a-zA-Z][a-zA-Z\d+\-.]*:/u.test(candidate)) {
    candidate = `https://${candidate}`
  }
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new RemoteError('mesh/invalid-request', `Invalid browser URL: ${trimmed}`, { reason: 'invalid_url' })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new RemoteError('mesh/invalid-request', 'Only http:// and https:// URLs are allowed.', {
      reason: 'unsupported_scheme',
    })
  }
  return parsed.href
}

/**
 * Locate an installed Chrome or Chromium binary for managed headless browser sessions.
 * @param configuredPath - Optional explicit executable path from Settings.
 * @returns Absolute path to a Chrome/Chromium executable.
 */
export function resolveChromeExecutable(configuredPath?: string): string {
  const explicit = configuredPath?.trim()
  if (explicit !== undefined && explicit !== '') {
    if (!existsSync(explicit)) {
      throw new RemoteError('mesh/invalid-request', `Configured Chrome executable does not exist: ${explicit}`, {
        reason: 'missing_chrome_executable',
      })
    }
    return explicit
  }

  const candidates: string[] = []
  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      join(homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    )
  } else if (process.platform === 'win32') {
    const pf = process.env['PROGRAMFILES'] ?? 'C:\\Program Files'
    const pf86 = process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'
    const local = process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local')
    candidates.push(
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    )
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
    )
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }

  throw new RemoteError(
    'mesh/invalid-request',
    'No Chrome or Chromium browser was found. Install Google Chrome or configure Chrome executable path in Settings -> DSH Mesh.',
    { reason: 'missing_chrome_executable' },
  )
}

function asHttpEndpoint(endpoint: string): string | undefined {
  if (/^https?:/iu.test(endpoint)) {
    return endpoint.replace(/\/+$/u, '')
  }
  return undefined
}

function pickActivePageTarget(targets: readonly CdpTargetInfo[]): CdpTargetInfo | undefined {
  const pages = targets.filter(t => t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string' && t.webSocketDebuggerUrl !== '')
  if (pages.length === 0) return undefined
  const nonBlank = pages.find(t => t.url !== undefined && t.url !== '' && t.url !== 'about:blank')
  return nonBlank ?? pages[0]
}

async function fetchJsonTargets(cdpHttpUrl: string): Promise<CdpTargetInfo[]> {
  const res = await fetch(`${cdpHttpUrl}/json/list`, { signal: AbortSignal.timeout(4_000) })
  if (!res.ok) return []
  const data: unknown = await res.json()
  if (!Array.isArray(data)) return []
  return data.filter((item): item is CdpTargetInfo => (
    typeof item === 'object'
    && item !== null
    && typeof (item as { id?: unknown }).id === 'string'
    && typeof (item as { type?: unknown }).type === 'string'
  ))
}

/** Minimal WebSocket-backed CDP client bound to one page target. */
class CdpPageClient {
  private ws: WebSocket | undefined
  private nextId = 1
  private readonly pending = new Map<number, {
    resolve: (value: Record<string, unknown>) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  private closed = false

  constructor(
    readonly targetId: string,
    readonly wsUrl: string,
    private readonly onScreencastFrame: (frame: {
      readonly data: string
      readonly sessionId: number
      readonly width: number
      readonly height: number
    }) => void,
    private readonly onClose: () => void,
  ) {}

  get isOpen(): boolean {
    return !this.closed && this.ws?.readyState === WebSocket.OPEN
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error('CDP client already closed')
    const ws = new WebSocket(this.wsUrl)
    this.ws = ws
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.close()
        reject(new Error('CDP WebSocket connection timed out'))
      }, CDP_COMMAND_TIMEOUT_MS)

      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })

      ws.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('CDP WebSocket connection error'))
      }, { once: true })
    })

    ws.addEventListener('message', (event) => {
      const raw = typeof event.data === 'string' ? event.data : String(event.data)
      this.handleMessage(raw)
    })

    ws.addEventListener('close', () => {
      this.handleClosed()
    })
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (this.closed || this.ws === undefined || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`CDP page connection closed before ${method}`)
    }
    const id = this.nextId++
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP command timed out: ${method}`))
      }, CDP_COMMAND_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer })
      this.ws?.send(JSON.stringify({ id, method, params }))
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    const ws = this.ws
    this.ws = undefined
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error('CDP connection closed'))
    }
    this.pending.clear()
    if (ws !== undefined && ws.readyState === WebSocket.OPEN) {
      try {
        ws.close()
      } catch (_closeErr: unknown) {
        // Closing an already terminating WebSocket needs no further handling.
      }
    }
  }

  private handleMessage(raw: string): void {
    let parsed: Record<string, unknown> | undefined
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>
    } catch (_badJson: unknown) {
      // Ignore malformed CDP payloads.
    }
    if (parsed === undefined) return

    const id = parsed['id']
    if (typeof id === 'number') {
      const entry = this.pending.get(id)
      if (entry === undefined) return
      this.pending.delete(id)
      clearTimeout(entry.timer)
      const errObj = parsed['error'] as { message?: string } | undefined
      if (errObj !== undefined) {
        entry.reject(new Error(errObj.message ?? 'CDP error'))
      } else {
        const result = parsed['result']
        entry.resolve(typeof result === 'object' && result !== null ? result as Record<string, unknown> : {})
      }
      return
    }

    if (parsed['method'] === 'Page.screencastFrame') {
      const params = parsed['params'] as {
        data?: string
        sessionId?: number
        metadata?: { deviceWidth?: number; deviceHeight?: number }
      } | undefined
      if (typeof params?.data === 'string' && typeof params.sessionId === 'number') {
        const width = typeof params.metadata?.deviceWidth === 'number' && params.metadata.deviceWidth > 0
          ? Math.round(params.metadata.deviceWidth)
          : DEFAULT_VIEWPORT_WIDTH
        const height = typeof params.metadata?.deviceHeight === 'number' && params.metadata.deviceHeight > 0
          ? Math.round(params.metadata.deviceHeight)
          : DEFAULT_VIEWPORT_HEIGHT
        // Acknowledge immediately so Chrome keeps delivering subsequent frames.
        void this.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {
          // Acknowledging on a closing connection is benign.
        })
        this.onScreencastFrame({
          data: params.data,
          sessionId: params.sessionId,
          width,
          height,
        })
      }
    }
  }

  private handleClosed(): void {
    if (this.closed) return
    this.closed = true
    this.ws = undefined
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error('CDP connection closed'))
    }
    this.pending.clear()
    this.onClose()
  }
}

interface ManagedBrowserSlot {
  readonly ownerKey: string
  proxyServer?: Server | undefined
  proxyUrl?: string | undefined
  proxyPromise?: Promise<string> | undefined
  child?: ChildProcess | undefined
  userDataDir?: string | undefined
  cdpHttpUrl?: string | undefined
  launchPromise?: Promise<string> | undefined
  pageClient?: CdpPageClient | undefined
  screencastActive: boolean
  pollTimer?: ReturnType<typeof setInterval> | undefined
  readonly viewers: Set<FrameSubscriber>
  status: MeshBrowserFrameEvent['status']
  url?: string | undefined
  title?: string | undefined
  width: number
  height: number
  frameBase64?: string | undefined
  error?: string | undefined
  updatedAt: number
}

/** Optional dependencies for testing {@link ManagedChromeManager}. */
export interface ManagedChromeManagerOptions {
  /** Reader returning the live persisted browser configuration. */
  readonly readConfig: () => MeshBrowserConfig
  /** Optional logger for non-fatal diagnostics. */
  readonly logWarn?: (message: string) => void
}

interface SpareProxy {
  readonly server: Server
  readonly url: string
  assign: (slot: ManagedBrowserSlot) => void
}

const SPARE_PROXY_POOL_SIZE = 2

/**
 * Manages lazy headless Chrome processes, per-session loopback CDP proxies,
 * on-demand CDP screencasting, and interactive input forwarding.
 */
export class ManagedChromeManager {
  private readonly slots = new Map<string, ManagedBrowserSlot>()
  private readonly spares: SpareProxy[] = []
  private readonly activitySubscribers = new Set<ActivitySubscriber>()
  private replenishing = 0
  private disposed = false

  constructor(private readonly options: ManagedChromeManagerOptions) {}

  /**
   * Pre-bind the shared Standard loopback proxy and spare listeners so external
   * sessions can claim isolated proxy URLs synchronously during launch.
   */
  async start(): Promise<void> {
    if (this.disposed) return
    await this.ensureProxyUrl(STANDARD_BROWSER_OWNER)
    await this.replenishSpares()
  }

  /**
   * Synchronously claim an isolated loopback proxy URL for `ownerKey`.
   * Falls back to the shared Standard proxy URL only if the spare pool is momentarily empty.
   * @param ownerKey - Owning session identifier or `standard`.
   * @returns Bound loopback HTTP origin, or `undefined` before {@link start}.
   */
  claimProxyUrlSync(ownerKey: string): string | undefined {
    const slot = this.getOrCreateSlot(ownerKey)
    if (slot.proxyUrl !== undefined) return slot.proxyUrl
    const spare = this.spares.shift()
    if (spare !== undefined) {
      spare.assign(slot)
      slot.proxyServer = spare.server
      slot.proxyUrl = spare.url
      void this.replenishSpares()
      return spare.url
    }
    void this.replenishSpares()
    return this.slots.get(STANDARD_BROWSER_OWNER)?.proxyUrl
  }

  private isDisposed(): boolean {
    return this.disposed
  }

  private async replenishSpares(): Promise<void> {
    while (!this.isDisposed() && this.spares.length + this.replenishing < SPARE_PROXY_POOL_SIZE) {
      this.replenishing += 1
      try {
        const spare = await this.createSpareProxy()
        if (this.isDisposed()) {
          spare.server.close()
        } else {
          this.spares.push(spare)
        }
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error)
        this.options.logWarn?.(`harness-mesh: failed to bind spare browser proxy: ${detail}`)
        break
      } finally {
        this.replenishing -= 1
      }
    }
  }

  private createSpareProxy(): Promise<SpareProxy> {
    return new Promise<SpareProxy>((resolve, reject) => {
      let boundSlot: ManagedBrowserSlot | undefined
      const server = createServer((req, res) => {
        if (boundSlot === undefined) {
          res.statusCode = 503
          res.end('Unassigned browser proxy')
          return
        }
        void this.handleProxyRequest(boundSlot, req, res)
      })
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (addr === null || typeof addr === 'string') {
          server.close()
          reject(new Error('Failed to bind spare browser proxy port'))
          return
        }
        resolve({
          server,
          url: `http://127.0.0.1:${String(addr.port)}`,
          assign(slot: ManagedBrowserSlot) {
            boundSlot = slot
          },
        })
      })
    })
  }

  /**
   * Ensure a lazy loopback HTTP proxy URL exists for `ownerKey` without starting Chrome.
   * Passing this URL to `chrome-devtools-mcp --browser-url` triggers Chrome launch only on
   * the first actual MCP tool call.
   * @param ownerKey - Owning session identifier or `standard`.
   * @returns Loopback HTTP origin (`http://127.0.0.1:<port>`).
   */
  async ensureProxyUrl(ownerKey: string): Promise<string> {
    const slot = this.getOrCreateSlot(ownerKey)
    if (slot.proxyUrl !== undefined) return slot.proxyUrl
    if (slot.proxyPromise !== undefined) return slot.proxyPromise

    slot.proxyPromise = new Promise<string>((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.handleProxyRequest(slot, req, res)
      })
      server.once('error', (error) => {
        slot.proxyPromise = undefined
        reject(error)
      })
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (addr === null || typeof addr === 'string') {
          server.close()
          slot.proxyPromise = undefined
          reject(new Error('Failed to bind local browser proxy port'))
          return
        }
        slot.proxyServer = server
        slot.proxyUrl = `http://127.0.0.1:${String(addr.port)}`
        resolve(slot.proxyUrl)
      })
    })
    return slot.proxyPromise
  }

  /**
   * Return the cached loopback proxy URL if already bound for `ownerKey`.
   * @param ownerKey - Owning session identifier or `standard`.
   * @returns Bound proxy URL, or `undefined` when not created yet.
   */
  getProxyUrl(ownerKey: string): string | undefined {
    return this.slots.get(ownerKey)?.proxyUrl
  }

  /**
   * Stream browser activation notifications so the Client can auto-open the
   * right-Sidebar Agent Browser tab when an agent starts browsing.
   * @param signal - Stream cancellation signal.
   * @returns Async iterable of browser activation/deactivation events.
   */
  async *observeActivity(signal: AbortSignal): AsyncIterable<MeshBrowserActivityEvent> {
    const sub: ActivitySubscriber = { queue: [], closed: false }
    this.activitySubscribers.add(sub)
    const onAbort = (): void => { closeWaiter(sub) }
    if (signal.aborted) {
      onAbort()
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      while (!sub.closed || sub.queue.length > 0) {
        const next = sub.queue.shift()
        if (next !== undefined) {
          yield next
          continue
        }
        await new Promise<void>((resolve) => {
          sub.waiter = resolve
        })
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.activitySubscribers.delete(sub)
    }
  }

  /**
   * Stream live JPEG screencast frames and page metadata for `ownerKey`.
   * Starts CDP screencasting lazily while at least one viewer is connected and
   * stops screencasting immediately when the last viewer unsubscribes.
   * @param ownerKey - Managed browser slot owner (`sessionId` or `standard`).
   * @param displaySessionId - Session identity stamped onto emitted frames.
   * @param signal - Stream cancellation signal.
   * @returns Coalesced async stream of browser frame events.
   */
  async *observeFrames(
    ownerKey: string,
    displaySessionId: SessionId,
    signal: AbortSignal,
  ): AsyncIterable<MeshBrowserFrameEvent> {
    const slot = this.getOrCreateSlot(ownerKey)
    const sub: FrameSubscriber = {
      sessionId: displaySessionId,
      pending: this.snapshotFor(slot, displaySessionId),
      closed: false,
    }
    slot.viewers.add(sub)
    this.startViewingSlot(slot)

    const onAbort = (): void => { closeWaiter(sub) }
    if (signal.aborted) {
      onAbort()
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    try {
      while (!sub.closed || sub.pending !== undefined) {
        const next = sub.pending
        if (next !== undefined) {
          sub.pending = undefined
          yield next
          continue
        }
        await new Promise<void>((resolve) => {
          sub.waiter = resolve
        })
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      slot.viewers.delete(sub)
      if (slot.viewers.size === 0) {
        this.stopViewingSlot(slot)
      }
    }
  }

  /**
   * Execute an interactive control action from the right-Sidebar Agent Browser tab.
   * @param ownerKey - Managed browser slot owner (`sessionId` or `standard`).
   * @param displaySessionId - Session identity stamped onto the returned snapshot.
   * @param action - Interactive command payload.
   * @returns Updated frame/status snapshot after applying the action.
   */
  async performAction(
    ownerKey: string,
    displaySessionId: SessionId,
    action: MeshBrowserActionRequest,
  ): Promise<MeshBrowserFrameEvent> {
    const slot = this.getOrCreateSlot(ownerKey)
    if (action.kind === 'stop') {
      await this.stopBrowserProcess(slot)
      this.emitActivity({ sessionId: ownerKey, active: false, updatedAt: Date.now() })
      return this.snapshotFor(slot, displaySessionId)
    }

    if (action.kind === 'launch') {
      await this.ensureCdpHttpUrl(slot)
      await this.ensurePageClient(slot, slot.viewers.size > 0)
      await this.captureImmediateFrame(slot)
      return this.snapshotFor(slot, displaySessionId)
    }

    await this.ensureCdpHttpUrl(slot)
    const client = await this.ensurePageClient(slot, slot.viewers.size > 0)
    if (client === undefined) {
      throw new RemoteError('mesh/invalid-request', 'No active browser page is available.', {
        reason: 'no_browser_page',
      })
    }

    switch (action.kind) {
      case 'navigate': {
        const url = normalizeBrowserNavigationUrl(action.url)
        await client.send('Page.navigate', { url })
        slot.url = url
        slot.updatedAt = Date.now()
        this.broadcastSlot(slot)
        break
      }
      case 'back': {
        await this.navigateHistory(client, -1)
        break
      }
      case 'forward': {
        await this.navigateHistory(client, 1)
        break
      }
      case 'reload': {
        await client.send('Page.reload', {})
        break
      }
      case 'mouse': {
        const params: Record<string, unknown> = {
          type: action.type,
          x: Math.round(action.x),
          y: Math.round(action.y),
        }
        if (action.type === 'mouseWheel') {
          params['deltaX'] = action.deltaX ?? 0
          params['deltaY'] = action.deltaY ?? 0
        } else {
          if (action.button !== undefined) params['button'] = action.button
          if (action.clickCount !== undefined) params['clickCount'] = action.clickCount
        }
        await client.send('Input.dispatchMouseEvent', params)
        break
      }
      case 'key': {
        const special = SPECIAL_KEY_CODES[action.key]
        const code = action.code ?? special?.code ?? action.key
        const keyCode = special?.keyCode
        const text = action.text ?? special?.text ?? (action.key.length === 1 ? action.key : undefined)
        const downParams: Record<string, unknown> = {
          type: text !== undefined ? 'keyDown' : 'rawKeyDown',
          key: action.key,
          code,
          ...(keyCode === undefined ? {} : { windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }),
          ...(text === undefined ? {} : { text, unmodifiedText: text }),
        }
        await client.send('Input.dispatchKeyEvent', downParams)
        await client.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: action.key,
          code,
          ...(keyCode === undefined ? {} : { windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }),
        })
        break
      }
      case 'text': {
        if (action.text !== '') {
          await client.send('Input.insertText', { text: action.text })
        }
        break
      }
      default:
        return assertNever(action)
    }

    if (!slot.screencastActive) {
      await this.captureImmediateFrame(slot)
    }
    return this.snapshotFor(slot, displaySessionId)
  }

  /**
   * Release all resources (proxy listener, CDP connection, and managed Chrome
   * process) owned by one `ownerKey`.
   * @param ownerKey - Owning session identifier or `standard`.
   */
  async disposeOwner(ownerKey: string): Promise<void> {
    const slot = this.slots.get(ownerKey)
    if (slot === undefined) return
    this.slots.delete(ownerKey)
    for (const sub of slot.viewers) {
      sub.closed = true
      sub.waiter?.()
      sub.waiter = undefined
    }
    slot.viewers.clear()
    await this.stopBrowserProcess(slot)
    const server = slot.proxyServer
    slot.proxyServer = undefined
    slot.proxyUrl = undefined
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server.close(() => { resolve() })
      })
    }
  }

  /** Dispose all proxy listeners, CDP sessions, and managed Chrome processes on Host shutdown. */
  async disposeAll(): Promise<void> {
    this.disposed = true
    for (const sub of this.activitySubscribers) {
      sub.closed = true
      sub.waiter?.()
      sub.waiter = undefined
    }
    this.activitySubscribers.clear()
    const unusedSpares = this.spares.splice(0)
    await Promise.allSettled(unusedSpares.map(spare => new Promise<void>((resolve) => {
      spare.server.close(() => { resolve() })
    })))
    const keys = [...this.slots.keys()]
    await Promise.allSettled(keys.map(key => this.disposeOwner(key)))
  }

  private getOrCreateSlot(ownerKey: string): ManagedBrowserSlot {
    let slot = this.slots.get(ownerKey)
    if (slot !== undefined) return slot
    slot = {
      ownerKey,
      screencastActive: false,
      viewers: new Set(),
      status: 'idle',
      width: DEFAULT_VIEWPORT_WIDTH,
      height: DEFAULT_VIEWPORT_HEIGHT,
      updatedAt: Date.now(),
    }
    this.slots.set(ownerKey, slot)
    return slot
  }

  private snapshotFor(slot: ManagedBrowserSlot, sessionId: SessionId): MeshBrowserFrameEvent {
    return {
      sessionId,
      status: slot.status,
      ...(slot.url === undefined ? {} : { url: slot.url }),
      ...(slot.title === undefined ? {} : { title: slot.title }),
      width: slot.width,
      height: slot.height,
      ...(slot.frameBase64 === undefined ? {} : { frameBase64: slot.frameBase64 }),
      ...(slot.error === undefined ? {} : { error: slot.error }),
      updatedAt: slot.updatedAt,
    }
  }

  private broadcastSlot(slot: ManagedBrowserSlot): void {
    for (const sub of slot.viewers) {
      if (sub.closed) continue
      // Coalesce frames so slow viewers always render the newest frame without backlog lag.
      sub.pending = this.snapshotFor(slot, sub.sessionId)
      sub.waiter?.()
      sub.waiter = undefined
    }
  }

  private emitActivity(event: MeshBrowserActivityEvent): void {
    for (const sub of this.activitySubscribers) {
      if (sub.closed) continue
      sub.queue.push(event)
      sub.waiter?.()
      sub.waiter = undefined
    }
  }

  private async handleProxyRequest(
    slot: ManagedBrowserSlot,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (this.disposed) {
      res.statusCode = 503
      res.end('Host shutting down')
      return
    }
    try {
      const targetBase = await this.ensureCdpHttpUrl(slot)
      const path = req.url ?? '/json/version'
      const upstream = await fetch(`${targetBase}${path}`, {
        method: req.method ?? 'GET',
        signal: AbortSignal.timeout(10_000),
      })
      const body = Buffer.from(await upstream.arrayBuffer())
      res.statusCode = upstream.status
      const contentType = upstream.headers.get('content-type')
      if (contentType !== null) res.setHeader('content-type', contentType)
      res.end(body)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      slot.status = 'error'
      slot.error = message
      slot.updatedAt = Date.now()
      this.broadcastSlot(slot)
      res.statusCode = 502
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ error: message }))
    }
  }

  private async ensureCdpHttpUrl(slot: ManagedBrowserSlot): Promise<string> {
    const config = this.options.readConfig()
    if (config.mode === 'attach') {
      if (config.endpoint === undefined) {
        throw new RemoteError('mesh/invalid-request', 'Attach mode requires a Chrome debugging endpoint URL.', {
          reason: 'missing_browser_endpoint',
        })
      }
      const httpUrl = asHttpEndpoint(config.endpoint)
      if (httpUrl === undefined) {
        throw new RemoteError(
          'mesh/invalid-request',
          'Right-Sidebar live preview in attach mode requires an HTTP(S) debugging URL (for example http://127.0.0.1:9222).',
          { reason: 'unsupported_attach_endpoint' },
        )
      }
      slot.cdpHttpUrl = httpUrl
      slot.status = 'ready'
      slot.error = undefined
      slot.updatedAt = Date.now()
      this.broadcastSlot(slot)
      this.emitActivity({
        sessionId: slot.ownerKey,
        active: true,
        ...(slot.url === undefined ? {} : { url: slot.url }),
        updatedAt: slot.updatedAt,
      })
      return httpUrl
    }

    if (slot.cdpHttpUrl !== undefined && slot.child !== undefined && slot.child.exitCode === null) {
      return slot.cdpHttpUrl
    }
    if (slot.launchPromise !== undefined) return slot.launchPromise

    slot.status = 'starting'
    slot.error = undefined
    slot.updatedAt = Date.now()
    this.broadcastSlot(slot)

    slot.launchPromise = this.spawnHeadlessChrome(slot, config.executablePath)
      .then((url) => {
        slot.cdpHttpUrl = url
        slot.status = 'ready'
        slot.error = undefined
        slot.updatedAt = Date.now()
        this.broadcastSlot(slot)
        this.emitActivity({
          sessionId: slot.ownerKey,
          active: true,
          ...(slot.url === undefined ? {} : { url: slot.url }),
          updatedAt: slot.updatedAt,
        })
        if (slot.viewers.size > 0) {
          this.startViewingSlot(slot)
        }
        return url
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        slot.status = 'error'
        slot.error = message
        slot.updatedAt = Date.now()
        this.broadcastSlot(slot)
        throw error
      })
      .finally(() => {
        slot.launchPromise = undefined
      })

    return slot.launchPromise
  }

  private async spawnHeadlessChrome(slot: ManagedBrowserSlot, configuredPath?: string): Promise<string> {
    const executable = resolveChromeExecutable(configuredPath)
    const userDataDir = await mkdtemp(join(tmpdir(), 'dsh-mesh-chrome-'))
    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${userDataDir}`,
      `--window-size=${String(DEFAULT_VIEWPORT_WIDTH)},${String(DEFAULT_VIEWPORT_HEIGHT)}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-sync',
      '--metrics-recording-only',
      '--mute-audio',
      'about:blank',
    ]

    const child = spawn(executable, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    slot.child = child
    slot.userDataDir = userDataDir

    let stderrLog = ''
    try {
      const cdpHttpUrl = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for headless Chrome DevTools endpoint (${stderrLog.slice(-400)})`))
        }, CHROME_LAUNCH_TIMEOUT_MS)

        const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
          clearTimeout(timer)
          reject(new Error(`Headless Chrome exited before ready (code=${String(code)}, signal=${String(signal)}): ${stderrLog.slice(-400)}`))
        }
        const onError = (error: Error): void => {
          clearTimeout(timer)
          reject(error)
        }
        child.once('exit', onExit)
        child.once('error', onError)
        child.stderr.on('data', (chunk: Buffer) => {
          stderrLog += chunk.toString('utf8')
          const match = /DevTools listening on ws:\/\/([^/]+)\/devtools\/browser\/[^\s]+/u.exec(stderrLog)
          if (match?.[1] !== undefined) {
            clearTimeout(timer)
            child.off('exit', onExit)
            child.off('error', onError)
            resolve(`http://${match[1]}`)
          }
        })
      })

      child.once('exit', () => {
        if (slot.child === child) {
          slot.child = undefined
          slot.cdpHttpUrl = undefined
          slot.pageClient?.close()
          slot.pageClient = undefined
          slot.screencastActive = false
          if (slot.status !== 'error') {
            slot.status = 'idle'
          }
          slot.updatedAt = Date.now()
          this.broadcastSlot(slot)
          this.emitActivity({ sessionId: slot.ownerKey, active: false, updatedAt: slot.updatedAt })
          const dir = slot.userDataDir
          slot.userDataDir = undefined
          if (dir !== undefined) {
            void rm(dir, { recursive: true, force: true }).catch(() => {
              // Best-effort temp profile cleanup after Chrome exits.
            })
          }
        }
      })

      return cdpHttpUrl
    } catch (error: unknown) {
      if (slot.child === child) slot.child = undefined
      if (slot.userDataDir === userDataDir) slot.userDataDir = undefined
      try {
        child.kill('SIGTERM')
      } catch (_killErr: unknown) {
        // Process already exited.
      }
      await rm(userDataDir, { recursive: true, force: true }).catch(() => {
        // Best-effort cleanup of failed launch profile.
      })
      throw error
    }
  }

  private async stopBrowserProcess(slot: ManagedBrowserSlot): Promise<void> {
    this.stopViewingSlot(slot)
    const child = slot.child
    slot.child = undefined
    slot.cdpHttpUrl = undefined
    const dir = slot.userDataDir
    slot.userDataDir = undefined

    if (child !== undefined && child.exitCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch (_forceKillErr: unknown) {
            // Process already exited before SIGKILL.
          }
          resolve()
        }, 3_000)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
        try {
          child.kill('SIGTERM')
        } catch (_termErr: unknown) {
          clearTimeout(timer)
          resolve()
        }
      })
    }

    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => {
        // Best-effort cleanup of temp Chrome profile.
      })
    }

    slot.status = 'idle'
    slot.url = undefined
    slot.title = undefined
    slot.frameBase64 = undefined
    slot.error = undefined
    slot.updatedAt = Date.now()
    this.broadcastSlot(slot)
  }

  private startViewingSlot(slot: ManagedBrowserSlot): void {
    if (this.disposed || slot.viewers.size === 0) return
    if (slot.cdpHttpUrl !== undefined) {
      void this.ensurePageClient(slot, true)
        .then(() => this.captureImmediateFrame(slot))
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          this.options.logWarn?.(`harness-mesh: browser viewer attach failed (${slot.ownerKey}): ${message}`)
        })
    }
    if (slot.pollTimer === undefined) {
      slot.pollTimer = setInterval(() => {
        if (slot.viewers.size === 0 || slot.cdpHttpUrl === undefined) return
        void this.refreshActiveTarget(slot)
      }, TARGET_POLL_INTERVAL_MS)
    }
  }

  private stopViewingSlot(slot: ManagedBrowserSlot): void {
    if (slot.pollTimer !== undefined) {
      clearInterval(slot.pollTimer)
      slot.pollTimer = undefined
    }
    const client = slot.pageClient
    slot.pageClient = undefined
    slot.screencastActive = false
    if (client !== undefined) {
      if (client.isOpen) {
        void client.send('Page.stopScreencast', {}).catch(() => {
          // Stopping screencast during teardown is best-effort.
        })
      }
      client.close()
    }
  }

  private async refreshActiveTarget(slot: ManagedBrowserSlot): Promise<void> {
    if (slot.cdpHttpUrl === undefined || slot.viewers.size === 0) return
    let targets: CdpTargetInfo[]
    try {
      targets = await fetchJsonTargets(slot.cdpHttpUrl)
    } catch (_pollErr: unknown) {
      // Transient CDP list errors resolve on the next poll tick.
      return
    }
    const active = pickActivePageTarget(targets)
    if (active === undefined) return

    const metadataChanged = active.url !== slot.url || active.title !== slot.title
    if (metadataChanged) {
      slot.url = active.url
      slot.title = active.title
      slot.updatedAt = Date.now()
      this.broadcastSlot(slot)
    }

    if (slot.pageClient === undefined || !slot.pageClient.isOpen || slot.pageClient.targetId !== active.id) {
      await this.attachToTarget(slot, active, true)
      await this.captureImmediateFrame(slot)
    }
  }

  private async ensurePageClient(slot: ManagedBrowserSlot, withScreencast: boolean): Promise<CdpPageClient | undefined> {
    if (slot.cdpHttpUrl === undefined) return undefined
    if (slot.pageClient !== undefined && slot.pageClient.isOpen) {
      if (withScreencast && !slot.screencastActive) {
        await this.enableScreencast(slot, slot.pageClient)
      }
      return slot.pageClient
    }
    const targets = await fetchJsonTargets(slot.cdpHttpUrl)
    const active = pickActivePageTarget(targets)
    if (active === undefined) return undefined
    return this.attachToTarget(slot, active, withScreencast)
  }

  private async attachToTarget(
    slot: ManagedBrowserSlot,
    target: CdpTargetInfo,
    withScreencast: boolean,
  ): Promise<CdpPageClient | undefined> {
    if (target.webSocketDebuggerUrl === undefined) return undefined
    const previous = slot.pageClient
    slot.pageClient = undefined
    slot.screencastActive = false
    previous?.close()

    const client = new CdpPageClient(
      target.id,
      target.webSocketDebuggerUrl,
      (frame) => {
        if (slot.pageClient !== client) return
        slot.frameBase64 = frame.data
        slot.width = frame.width
        slot.height = frame.height
        slot.status = 'ready'
        slot.error = undefined
        slot.updatedAt = Date.now()
        this.broadcastSlot(slot)
      },
      () => {
        if (slot.pageClient === client) {
          slot.pageClient = undefined
          slot.screencastActive = false
        }
      },
    )

    await client.connect()
    slot.pageClient = client
    slot.url = target.url
    slot.title = target.title
    slot.status = 'ready'
    slot.updatedAt = Date.now()
    await client.send('Page.enable', {})
    if (withScreencast) {
      await this.enableScreencast(slot, client)
    }
    this.broadcastSlot(slot)
    return client
  }

  private async enableScreencast(slot: ManagedBrowserSlot, client: CdpPageClient): Promise<void> {
    await client.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 72,
      maxWidth: DEFAULT_VIEWPORT_WIDTH,
      maxHeight: DEFAULT_VIEWPORT_HEIGHT,
      everyNthFrame: 1,
    })
    slot.screencastActive = true
  }

  private async captureImmediateFrame(slot: ManagedBrowserSlot): Promise<void> {
    const client = slot.pageClient
    if (client === undefined || !client.isOpen) return
    let result: Record<string, unknown> | undefined
    try {
      result = await client.send('Page.captureScreenshot', { format: 'jpeg', quality: 72 })
    } catch (_captureErr: unknown) {
      // Static initial screenshot is best-effort; screencast delivers subsequent frames.
    }
    const data = result?.['data']
    if (typeof data === 'string' && data !== '') {
      slot.frameBase64 = data
      slot.status = 'ready'
      slot.updatedAt = Date.now()
      this.broadcastSlot(slot)
    }
  }

  private async navigateHistory(client: CdpPageClient, delta: -1 | 1): Promise<void> {
    const history = await client.send('Page.getNavigationHistory', {})
    const currentIndex = history['currentIndex']
    const entries = history['entries']
    if (typeof currentIndex !== 'number' || !Array.isArray(entries)) return
    const targetEntry = entries[currentIndex + delta] as { id?: number } | undefined
    if (typeof targetEntry?.id === 'number') {
      await client.send('Page.navigateToHistoryEntry', { entryId: targetEntry.id })
    }
  }
}
