/** Each ACP connection owns exactly one stdio process and its child processes. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { client, ndJsonStream, PROTOCOL_VERSION, RequestError,
  type AgentRequestMethod, type AgentRequestParamsByMethod, type AgentRequestResponsesByMethod,
  type ClientConnection, type InitializeResponse, type SessionNotification,
} from '@agentclientprotocol/sdk/unstable'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { mergeHarnessEnv, type HarnessDriverConfig } from '@deepseek-ai/dsh-harness-interface'
import { air, fields } from './extensions.ts'
import type { Turn } from './turn.ts'

const SHARED_ENV = new Set([
  'HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'COLORTERM',
  'SSH_AUTH_SOCK', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP',
])

/** Provider-specific executable and credential environment. */
export interface Adapter {
  id: string
  displayName: string
  executable: string
  entry?: string
  defaultEnv?: Record<string, string>
  prefixes: string[]
  apiKey: string
  baseUrl: string
  login: string
  keyMethod?: string
  defaultMode: string
}

/** Bounds for noninteractive requests and cancellation. */
export interface AcpLimits {
  requestTimeoutMs: number
  closeTimeoutMs: number
}

/** An unavailable operation must stop the caller before it sends a prompt.
 * @param operation - missing operation or option.
 * @returns a diagnostic that identifies the unsupported feature.
 */
export function unsupported(operation: string): HarnessError {
  return new HarnessError(`ACP server does not support ${operation}. Check the adapter version and settings.`, 'ACP_UNSUPPORTED')
}

const SAFE_PROVIDER_ID = /^[a-zA-Z0-9._-]{1,64}$/

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function safeProviderId(value: unknown): string | undefined {
  const text = nonEmptyString(value)
  return text !== undefined && SAFE_PROVIDER_ID.test(text) ? text : undefined
}

function structuredRequestFailure(
  cause: RequestError,
  operation: string,
  adapterName: string,
): HarnessError | undefined {
  const data = fields(cause.data)
  const reason = nonEmptyString(data.reason)
  const startupReason = nonEmptyString(data.startupFailureReason)
  if (cause.code === -32000) {
    if (reason === 'claude_subscription_not_supported') {
      return new HarnessError(
        `${adapterName} subscription sign-in is not supported under the current configuration. Configure an API key or supported provider, then retry.`,
        'ACP_AUTH_REQUIRED',
        { cause },
      )
    }
    if (startupReason === 'gateway_signin_required') {
      return new HarnessError(
        `${adapterName} requires signing in to the configured gateway. Authenticate and retry.`,
        'ACP_AUTH_REQUIRED',
        { cause },
      )
    }
    if (startupReason === 'org_pin_mismatch' || startupReason === 'org_config_refused') {
      return new HarnessError(
        `${adapterName} account organization does not match the required configuration. Sign in with an authorized account and retry.`,
        'ACP_AUTH_REQUIRED',
        { cause },
      )
    }
    return new HarnessError('ACP sign-in required.', 'ACP_AUTH_REQUIRED', { cause })
  }
  switch (reason) {
    case 'thread_active_writer':
      return new HarnessError(
        `${adapterName} session is in use by another client (such as the desktop app, CLI, or IDE extension). Close the session there or quit that client, then retry.`,
        'ACP_SESSION_IN_USE',
        { cause },
      )
    case 'session_already_open':
      return new HarnessError(
        `${adapterName} session is already open or being read on this connection. Wait for the active operation to finish or close the session, then retry.`,
        'ACP_SESSION_IN_USE',
        { cause },
      )
    case 'forked_history_in_use':
      return new HarnessError(
        `${adapterName} session cannot be removed while forked sessions still reference its history. Delete or archive the forked sessions first.`,
        'ACP_SESSION_IN_USE',
        { cause },
      )
    case 'archived':
      return new HarnessError(
        `${adapterName} session is archived. Unarchive it first or start a new session.`,
        'ACP_SESSION_ARCHIVED',
        { cause },
      )
    case 'model_provider_mismatch': {
      const expected = safeProviderId(data.modelProvider)
      const current = safeProviderId(data.currentModelProvider)
      const message = expected !== undefined && current !== undefined
        ? `${adapterName} session uses model provider "${expected}" and cannot continue on "${current}". Switch back to "${expected}" in settings, or start a new session.`
        : `${adapterName} session uses a different model provider than the current configuration. Restore the original provider settings, or start a new session.`
      return new HarnessError(message, 'ACP_PROVIDER_MISMATCH', { cause })
    }
    case 'model_provider_not_configured': {
      const expected = safeProviderId(data.modelProvider)
      const message = expected !== undefined
        ? `${adapterName} session requires model provider "${expected}", which is not configured. Configure "${expected}" in settings, or start a new session.`
        : `${adapterName} session requires an unconfigured model provider. Configure that provider in settings, or start a new session.`
      return new HarnessError(message, 'ACP_PROVIDER_MISMATCH', { cause })
    }
    case 'model_provider_policy_conflict': {
      const expected = safeProviderId(data.modelProvider)
      const required = safeProviderId(data.requiredModelProvider)
      const message = expected !== undefined && required !== undefined
        ? `${adapterName} session uses model provider "${expected}", which conflicts with policy requiring "${required}". Start a new session under "${required}".`
        : `${adapterName} session conflicts with the active model provider policy. Start a new session under the required provider.`
      return new HarnessError(message, 'ACP_PROVIDER_MISMATCH', { cause })
    }
    default:
      break
  }
  if (startupReason === 'cwd_unavailable') {
    return new HarnessError(
      `${adapterName} workspace directory is unavailable. Check that the folder exists and is accessible, then retry.`,
      'ACP_WORKSPACE',
      { cause },
    )
  }
  if (startupReason === 'proxy_invalid') {
    return new HarnessError(
      `${adapterName} failed to start because the proxy configuration is invalid. Fix or unset HTTP_PROXY/HTTPS_PROXY, then retry.`,
      'ACP_REQUEST_FAILED',
      { cause },
    )
  }
  if (Array.isArray(data.settingsErrors) && data.settingsErrors.length > 0) {
    return new HarnessError(
      `${adapterName} failed to start because its local settings file is invalid. Fix the adapter settings file, then retry.`,
      'ACP_REQUEST_FAILED',
      { cause },
    )
  }
  if (cause.code === -32600) {
    return new HarnessError(
      `${adapterName} rejected ${operation} (-32600). Check whether the session is in use by another client, archived, or incompatible with the current model or settings.`,
      'ACP_REQUEST_FAILED',
      { cause },
    )
  }
  return undefined
}

/** Keep subprocess output and untrusted JSON-RPC data out of diagnostics while surfacing recognized structured reasons.
 * @param cause - foreign failure.
 * @param operation - ACP operation being performed.
 * @param adapterName - display name of the ACP adapter for actionable summaries.
 * @returns owned failure with a safe, actionable summary.
 */
export function failure(cause: unknown, operation: string, adapterName = 'ACP'): HarnessError {
  if (cause instanceof HarnessError) return cause
  if (cause instanceof RequestError) {
    if (cause.code === -32002) return new HarnessError('ACP session was not found. Start a new session or refresh history.', 'ACP_SESSION_NOT_FOUND', { cause })
    if (cause.code === -32003) return new HarnessError('ACP usage limit or quota exceeded. Check account quota or retry after reset.', 'ACP_QUOTA_EXCEEDED', { cause })
    if (cause.code === -32004) return new HarnessError('ACP server is overloaded. Retry shortly.', 'ACP_OVERLOADED', { cause })
    if (cause.code === -32022) return unsupported('protocol version')
    if (cause.code === -32601) return unsupported(operation)
    const structured = structuredRequestFailure(cause, operation, adapterName)
    if (structured !== undefined) return structured
    return new HarnessError(`ACP ${operation} failed (${cause.code}). Check the account, session and workspace.`, 'ACP_REQUEST_FAILED', { cause })
  }
  return new HarnessError(`ACP ${operation} failed. Check the adapter executable and connection.`, 'ACP_DISCONNECTED', { cause })
}

function resolveAdapterNodeExecutable(): { command: string; needsElectronAsNode: boolean } {
  const desktopExe = process.env.DSH_DESKTOP_NODE_EXECUTABLE?.trim()
  const command = desktopExe && existsSync(desktopExe) ? desktopExe : process.execPath
  const needsElectronAsNode = Boolean(process.versions.electron) || command === desktopExe
  if (process.platform === 'darwin' && needsElectronAsNode) {
    const macOsDir = dirname(command)
    const contentsDir = dirname(macOsDir)
    if (basename(macOsDir) === 'MacOS' && basename(contentsDir) === 'Contents' && dirname(contentsDir).endsWith('.app')) {
      const bundledNode = join(contentsDir, 'Resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node')
      if (existsSync(bundledNode)) return { command: bundledNode, needsElectronAsNode: false }
      const exeName = basename(command)
      for (const helper of exeName === 'Electron' ? ['Electron Helper'] : [`${exeName} Helper`, 'Electron Helper']) {
        const helperExe = join(contentsDir, 'Frameworks', `${helper}.app`, 'Contents', 'MacOS', helper)
        if (existsSync(helperExe)) return { command: helperExe, needsElectronAsNode: true }
      }
    }
  }
  return { command, needsElectronAsNode }
}

/** Launch context for a single session, history operation or capability probe. */
export interface Launch {
  adapter: Adapter
  config: HarnessDriverConfig
  cwd: string
  env?: Readonly<Record<string, string>> | undefined
  mode?: string | undefined
  limits: AcpLimits
}

/** Own the SDK connection until the last request settles and the process exits. */
export class Connection {
  /** SDK connection for prompts, cancellation and negotiated extension requests. */
  readonly rpc: ClientConnection
  /** Resolved adapter entry point shown by environment diagnostics. */
  readonly executable: string
  private readonly child: ChildProcessWithoutNullStreams
  private readonly exited: Promise<void>
  /** Handshake response available after initialization. */
  init!: InitializeResponse
  /** Receives live or replayed updates. The listener checks the session identifier. */
  onUpdate?: (event: SessionNotification) => void
  /** Only the current prompt may receive interactive requests. */
  turn: Turn | undefined
  private closing?: Promise<void>
  private signedOut = false
  private spawnFailure?: HarnessError

  constructor(readonly launch: Launch) {
    const { adapter, config, cwd, mode } = launch
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined || key === 'CODEX_THREAD_ID') continue
      if (SHARED_ENV.has(key.toUpperCase()) || adapter.prefixes.some(prefix => key.startsWith(prefix))) env[key] = value
    }
    for (const [key, value] of Object.entries(adapter.defaultEnv ?? {})) {
      if (env[key] === undefined) env[key] = value
    }
    Object.assign(env, config.extraEnv)
    if (config.apiKey) env[adapter.apiKey] = config.apiKey
    if (config.baseUrl && adapter.id !== 'codex') env[adapter.baseUrl] = config.baseUrl
    if (adapter.id === 'antigravity' && process.platform !== 'win32') {
      env.PATH = [env.PATH, join(homedir(), '.local', 'bin')].filter(Boolean).join(delimiter)
    }
    const base = Object.fromEntries(Object.entries(env)
      .filter(([key]) => key !== 'DSH_SESSION_ID' && !key.startsWith('DSH_MESH_')))
    const childEnv = mergeHarnessEnv(base, launch.env)
    this.executable = config.executablePath || adapter.entry || adapter.executable
    if (adapter.entry && config.executablePath && /^(claude|codex)(\.exe|\.cmd)?$/i.test(basename(config.executablePath))) {
      throw unsupported('ordinary CLI overrides. Clear the path or select ' + adapter.executable)
    }
    let command = this.executable
    const args: string[] = []
    if (adapter.entry && !config.executablePath) {
      const resolved = resolveAdapterNodeExecutable()
      command = resolved.command
      args.push(adapter.entry)
      if (resolved.needsElectronAsNode) childEnv.ELECTRON_RUN_AS_NODE = '1'
    } else if (adapter.id === 'antigravity') {
      args.push('acp', mode === 'yolo' ? '--dangerously-skip-permissions' : '--sandbox')
    }
    const child = this.child = spawn(command, args, {
      cwd, env: childEnv, stdio: 'pipe', detached: process.platform !== 'win32', windowsHide: true,
    })
    this.exited = new Promise(resolve => child.once('close', () => { resolve() }))
    child.stderr.resume()
    child.on('error', (cause: NodeJS.ErrnoException) => {
      this.spawnFailure = new HarnessError(`Cannot launch ${adapter.executable}. Check the ACP path and working directory.`,
        cause.code === 'ENOENT' ? 'ACP_MISSING' : 'ACP_SPAWN_FAILED', { cause })
      this.rpc.close(this.spawnFailure)
    })
    child.stdin.on('error', (error) => { this.rpc.close(error) })
    this.rpc = client()
      .onNotification('session/update', ({ params }) => this.onUpdate?.(params))
      .onNotification('auth/status_update', ({ params }) => {
        this.signedOut = params.state === 'unauthenticated'
        if (this.signedOut && this.turn) this.turn.error = 'ACP sign-in required.'
      })
      .onRequest('session/request_permission', ({ params, signal }) =>
        this.turn?.permission(params, signal) ?? { outcome: { outcome: 'cancelled' } })
      .onRequest('elicitation/create', ({ params, signal }) =>
        this.turn?.question(params, signal) ?? { action: 'cancel' })
      .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>))
  }

  /** Session operations advertised by this process. */
  get caps(): NonNullable<InitializeResponse['agentCapabilities']>['sessionCapabilities'] {
    return this.init.agentCapabilities?.sessionCapabilities
  }

  /** Whether this session can be reopened after releasing the process. */
  get canResume(): boolean {
    return !!(this.caps?.resume || this.init.agentCapabilities?.loadSession)
  }

  /** The server can append Mesh instructions without replacing its own prompt. */
  get canAppend(): boolean {
    const agy = fields(this.init.agentCapabilities?._meta?.antigravity)
    return !!this.caps?.systemPrompt || (this.launch.adapter.id === 'antigravity' && fields(agy.systemPrompt).append === true)
  }

  /** An expired login requires a fresh connection before another prompt. */
  get needsLogin(): boolean { return this.signedOut }

  /** Whether the server can replay history without taking a writer lock. */
  get canRead(): boolean {
    return fields(this.init._meta?.sessionRead).supported === true
  }

  /** Prefer standard ACP methods when the peer also offers AIR archive operations. */
  get archiveProtocol() {
    if (this.caps?.archive) return 'acp'
    const capabilities = air(this.init._meta).capabilities
    if (Array.isArray(capabilities) && capabilities.includes('sessionArchive')) return 'air'
  }

  /** Negotiate the wire version and sign in when configured.
   * @param signal - Cancels startup.
   * @param sessionIndex - Request AIR archive operations for diagnostics and archive updates.
   * @returns Whether the server confirmed authentication or waived it.
   */
  async initialize(signal?: AbortSignal, sessionIndex = false): Promise<boolean> {
    const { config, adapter } = this.launch
    const gateway = adapter.id === 'codex' && !!config.baseUrl
    const capabilities = [
      'sessionFailure',
      ...(adapter.id === 'claude-code' ? ['sessionWriterGuard'] : []),
      ...(sessionIndex ? ['sessionIndex'] : []),
    ]
    this.init = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: 'dsh-mesh', version: '1' },
      clientCapabilities: {
        ...(adapter.id === 'codex' || adapter.id === 'claude-code'
          ? { _meta: { jetbrains: { air: { version: 1, capabilities } } } } : {}),
        ...(gateway ? { auth: { _meta: { gateway: true } } } : {}),
        elicitation: { form: {} }, session: { tokenUsage: {}, notices: {} },
      },
    }, signal)
    if (this.init.protocolVersion !== PROTOCOL_VERSION) throw unsupported(`protocol version ${this.init.protocolVersion}`)
    if (gateway) {
      if (!this.init.authMethods?.some(method => method.id === 'gateway')) throw unsupported('custom gateway authentication')
      const headers = config.apiKey ? { Authorization: 'Bearer ' + config.apiKey } : {}
      await this.request('authenticate', { methodId: 'gateway', _meta: { gateway: { baseUrl: config.baseUrl, headers } } }, signal)
    } else if (config.apiKey && adapter.keyMethod) {
      const methodId = adapter.keyMethod
      if (!this.init.authMethods?.some(method => method.id === methodId)) throw unsupported(`authenticate/${methodId}`)
      await this.request('authenticate', { methodId }, signal)
    }
    if (this.init.agentCapabilities?.auth?.status) {
      const { state } = await this.request('auth/status', {}, signal)
      this.signedOut = state === 'unauthenticated'
      if (this.signedOut) throw new HarnessError('ACP sign-in required.', 'ACP_AUTH_REQUIRED')
      return state === 'authenticated' || state === 'not_required'
    }
    return false
  }

  /** Run a noninteractive SDK request under the configured deadline.
   * @param method - Negotiated ACP method.
   * @param params - Request payload.
   * @param signal - Optional caller cancellation.
   * @returns The validated ACP response.
   */
  async request<M extends AgentRequestMethod>(
    method: M, params: AgentRequestParamsByMethod[M], signal?: AbortSignal,
  ): Promise<AgentRequestResponsesByMethod[M]> {
    return this.timedRequest(method, signal, cancellationSignal =>
      this.rpc.agent.request(method, params, { cancellationSignal, stopWaitingOnCancel: true }))
  }

  /** Send an extension request whose result is conveyed by updates or successful completion.
   * @param method - Negotiated extension method.
   * @param params - Native session identity and optional history directory.
   * @param signal - Caller cancellation.
   * @returns Completion after the peer acknowledges the operation.
   */
  async extension(method: '_session/read' | '_session/archive' | '_session/unarchive',
    params: { sessionId: string; cwd?: string }, signal?: AbortSignal): Promise<void> {
    await this.timedRequest(method, signal, cancellationSignal =>
      this.rpc.agent.request(method, params, { cancellationSignal, stopWaitingOnCancel: true }))
  }

  private async timedRequest<T>(method: string, signal: AbortSignal | undefined, send: (signal: AbortSignal) => Promise<T>) {
    signal?.throwIfAborted()
    const timeout = AbortSignal.timeout(this.launch.limits.requestTimeoutMs)
    const cancellationSignal = signal ? AbortSignal.any([timeout, signal]) : timeout
    try {
      return await send(cancellationSignal)
    } catch (cause) {
      signal?.throwIfAborted()
      if (timeout.aborted) throw new HarnessError(`ACP ${method} timed out. Check the adapter before retrying.`, 'ACP_TIMEOUT', { cause })
      throw this.spawnFailure ?? failure(cause, method, this.launch.adapter.displayName)
    }
  }

  /** Stop the session and reap the process once.
   * @param sessionId - Active session to release when supported.
   * @returns The shared shutdown result.
   */
  close(sessionId?: string): Promise<void> {
    return this.closing ??= this.dispose(sessionId)
  }

  private async dispose(sessionId?: string) {
    const grace = this.launch.limits.closeTimeoutMs
    try {
      if (sessionId && this.capsAvailableForClose() && !this.rpc.signal.aborted) {
        try {
          await this.request('session/close', { sessionId }, AbortSignal.timeout(grace))
        } catch (_closeFailed: unknown) {
          // Teardown continues to close stdio and reap the dedicated child process below.
        }
      }
    } finally {
      this.rpc.close()
      this.child.stdin.end()
      const wait = () => Promise.race([this.exited.then(() => true), delay(grace, false, { ref: false })])
      if (!(await wait())) {
        this.kill('SIGTERM')
        if (!(await wait())) this.kill('SIGKILL')
      }
      await this.exited
    }
  }

  private capsAvailableForClose() {
    return this.caps?.close != null
  }

  private kill(signal: NodeJS.Signals) {
    if (!this.child.pid) return
    if (process.platform === 'win32') {
      this.child.kill(signal)
      return
    }
    try {
      process.kill(-this.child.pid, signal)
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ESRCH') throw failure(cause, 'shutdown', this.launch.adapter.displayName)
    }
  }
}
