/**
 * Host runtime plugin for external HarnessDriver implementations.
 *
 * Registers independent AgentFactory instances (`claude-code`, `codex`,
 * `antigravity`) on `ctx.agents` and exposes the `harness` Typert Remote
 * service for driver discovery, per-driver model catalogs, model selection,
 * and blank-session creation/replacement.
 *
 * @module @deepseek-ai/dsh-harness-runtime
 */

import { Context, Service } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import {
  DEFAULT_AGENT_FACTORY,
  modelSelectionProjectionDefinition,
  type AgentHandle,
  type ModelSelectionProjectionState,
} from '@deepseek-ai/dsh-agent'
import type { InboxProjectionState } from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import { AntigravityDriver } from '@deepseek-ai/dsh-harness-antigravity'
import { ClaudeCodeDriver } from '@deepseek-ai/dsh-harness-claude-code'
import { CodexDriver } from '@deepseek-ai/dsh-harness-codex'
import {
  mergeHarnessEnv,
  type HarnessDriver,
  type HarnessMcpServerConfig,
} from '@deepseek-ai/dsh-harness-interface'
import { errorChain, HarnessError, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-storage-domain'
import { principalOf, Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-workspace'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { randomUUID } from 'node:crypto'
import { mkdir, realpath } from 'node:fs/promises'
import { DriverAgentFactory } from './driver-agent-factory.ts'
import { driverInboxProjectionDefinition } from './driver-inbox.ts'
import { HarnessConfigStore, toConfigView } from './config-store.ts'
import { NativeSync } from './native-sync.ts'
import { collectHarnessQuotas, type QuotaHarnessTarget, type QuotaProbeDeps } from './quota.ts'
import { HarnessSessionStore } from './store.ts'
import type {
  NativeLibrary,
  HarnessConfigUpdate,
  HarnessConfigView,
  HarnessDescriptor,
  HarnessEnvironmentSnapshot,
  HarnessEnvironmentStatus,
  HarnessModelCatalogSnapshot,
  HarnessModelCatalogResult,
  HarnessOnboardingState,
  HarnessQuotaSnapshot,
  HarnessQuotaStatus,
  HarnessSelectModelRequest,
  HarnessSelectModelResult,
  HarnessSessionInfo,
  HarnessSwitchRequest,
  HarnessSwitchResult,
  SessionLaunchContext,
  SessionLaunchContextProvider,
} from './types.ts'

export { DriverAgent } from './driver-agent.ts'
export { DriverAgentFactory } from './driver-agent-factory.ts'
export { DriverInbox, driverInboxProjectionDefinition } from './driver-inbox.ts'
export { DriverStreamAttempt } from './driver-stream.ts'
export { MarkdownFileLinkNormalizer, normalizeMarkdownFileLinks } from './file-links.ts'
export { HarnessConfigStore, maskSecret, toConfigView } from './config-store.ts'
export {
  buildClaudeAskUserAnswers,
  formatHarnessApprovalReason,
  parseClaudeAskUserQuestions,
  permissionModeFor,
} from './permissions.ts'
export {
  collectHarnessQuotas,
  probeAntigravityQuota,
  probeClaudeCodeQuota,
  probeCodexQuota,
  probeHarnessQuota,
  type QuotaHarnessTarget,
  type QuotaProbeDeps,
} from './quota.ts'
export { HarnessSessionStore } from './store.ts'
export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Independent multi-harness driver runtime and `harness` Remote service. */
    harnessRuntime: HarnessRuntimeService
  }
}

const STANDARD_DESCRIPTOR: HarnessDescriptor = {
  id: DEFAULT_AGENT_FACTORY,
  name: 'DSH (Standard)',
  supportsPresets: true,
}

const MODEL_CACHE_TTL_MS = 10 * 60_000
const MODEL_ERROR_RETRY_MS = 30_000
const MODEL_FETCH_TIMEOUT_MS = 35_000
const ENVIRONMENT_PROBE_TIMEOUT_MS = 45_000

const PROGRESS_UPDATE_GUIDANCE = 'Send the user a 1–2 sentence update before starting and at natural checkpoints so they can follow along. Say what you just found or finished, and what you\'re doing next.'
const FILE_LINK_GUIDANCE = 'For clickable local file links and inline images in this UI, use plain absolute filesystem paths wrapped in angle brackets — e.g. [notes.md](</absolute/path/to/notes.md>), [notes.md:24](</absolute/path/to/notes.md#L24>), or ![Preview](</absolute/path/to/image.png>) — and never use the file:// URI scheme.'

/** Harness runtime configuration. */
export interface HarnessRuntimeConfig {
  /** Milliseconds between automatic background environment probes. */
  readonly environmentCheckIntervalMs: number
  /** Milliseconds between automatic background model catalog refreshes. */
  readonly modelRefreshIntervalMs: number
  /** Milliseconds between automatic background quota refreshes. */
  readonly quotaRefreshIntervalMs: number
  /** Time budget in milliseconds for CLI-based quota probes such as `agy usage`. */
  readonly quotaCliTimeoutMs: number
  /** Time budget for each noninteractive ACP operation. */
  readonly acpRequestTimeoutMs?: number
  /** Grace period for ACP cancellation and process shutdown. */
  readonly acpCloseTimeoutMs?: number
  /** Pre-mounted drivers replacing the built-in set; Host configuration leaves this unset. */
  readonly drivers?: HarnessDriver[]
  /** Optional injectable quota probe dependencies for tests. */
  readonly quotaProbeDeps?: QuotaProbeDeps
}

interface HarnessRuntimeConfigInput {
  readonly acpRequestTimeoutMs?: number
  readonly acpCloseTimeoutMs?: number
  readonly environmentCheckIntervalMs?: number
  readonly modelRefreshIntervalMs?: number
  readonly quotaRefreshIntervalMs?: number
  readonly quotaCliTimeoutMs?: number
  readonly drivers?: HarnessDriver[]
  readonly quotaProbeDeps?: QuotaProbeDeps
}

const DEFAULT_HARNESS_RUNTIME_CONFIG: HarnessRuntimeConfig = {
  environmentCheckIntervalMs: 300_000,
  modelRefreshIntervalMs: 300_000,
  quotaRefreshIntervalMs: 300_000,
  quotaCliTimeoutMs: 45_000,
}

interface CachedModels {
  readonly result: HarnessModelCatalogResult
  readonly expiresAt: number
}

interface MinimalCredentialsService {
  describe?: (ref: string) => Promise<{ configured?: boolean; masked?: string }>
  set?: (ref: string, value: string) => Promise<void>
  delete?: (ref: string) => Promise<void>
}

interface MinimalSettingsService {
  describe?: () => { namespaces?: readonly { ns?: string; value?: Record<string, unknown> }[] }
}

/** Host service mounting independent external HarnessDriver AgentFactories and `harness` Remotes. */
export class HarnessRuntimeService extends TypertRemoteService {
  static inject = ['agents', 'sessions', 'sessionProjections', 'sessionData', 'typert']
  static Config: Schema<HarnessRuntimeConfigInput, HarnessRuntimeConfig> = Schema.object({
    environmentCheckIntervalMs: Schema.natural().min(1000).default(DEFAULT_HARNESS_RUNTIME_CONFIG.environmentCheckIntervalMs)
      .description('Milliseconds between automatic background environment probes.'),
    modelRefreshIntervalMs: Schema.natural().min(1000).default(DEFAULT_HARNESS_RUNTIME_CONFIG.modelRefreshIntervalMs)
      .description('Milliseconds between automatic background model catalog refreshes.'),
    quotaRefreshIntervalMs: Schema.natural().min(5000).default(DEFAULT_HARNESS_RUNTIME_CONFIG.quotaRefreshIntervalMs)
      .description('Milliseconds between automatic background quota refreshes.'),
    quotaCliTimeoutMs: Schema.natural().min(5000).max(300_000).default(DEFAULT_HARNESS_RUNTIME_CONFIG.quotaCliTimeoutMs)
      .description('Milliseconds before CLI-based quota probes such as agy usage time out.'),
    acpRequestTimeoutMs: Schema.natural().min(1).max(2147483647).default(30000),
    acpCloseTimeoutMs: Schema.natural().min(1).max(2147483647).default(1500),
    drivers: Schema.array(Schema.any()).default([]).hidden(),
    quotaProbeDeps: Schema.any().hidden(),
  }).default({ ...DEFAULT_HARNESS_RUNTIME_CONFIG, drivers: [] })

  private readonly store = new HarnessSessionStore()
  private readonly nativeSync = new NativeSync(this.ctx, this.store, () => Array.from(this.factories.values(), factory => factory.driver))
  private readonly configStore = new HarnessConfigStore()
  private readonly factories = new Map<string, DriverAgentFactory>()
  private readonly ownedHandles = new Map<SessionId, AgentHandle>()
  private readonly modelCache = new Map<string, CachedModels>()
  private readonly modelInflight = new Map<string, Promise<HarnessModelCatalogResult>>()
  private readonly modelCacheVersion = new Map<string, number>()
  private readonly pendingBackgroundJobs = new Set<Promise<void>>()
  private readonly disposeAbort = new AbortController()
  private readonly launchContextProviders = new Set<SessionLaunchContextProvider>()
  private readonly drivers: readonly HarnessDriver[] | undefined
  private readonly environmentCheckIntervalMs: number
  private readonly modelRefreshIntervalMs: number
  private readonly quotaRefreshIntervalMs: number
  private readonly quotaCliTimeoutMs: number
  private readonly quotaProbeDeps: QuotaProbeDeps | undefined
  private readonly limits: { requestTimeoutMs: number; closeTimeoutMs: number }
  private readonly environmentSubscribers = new Set<() => void>()
  private environmentSnapshot: HarnessEnvironmentSnapshot = { statuses: [] }
  private environmentProbe: Promise<readonly HarnessEnvironmentStatus[]> | undefined
  private environmentGeneration = 0
  private environmentTimer: ReturnType<typeof setInterval> | undefined
  private readonly modelSubscribers = new Set<() => void>()
  private agentScopeCtx: Context = this.ctx
  private modelSnapshot: HarnessModelCatalogSnapshot = { catalogs: {} }
  private modelTimer: ReturnType<typeof setInterval> | undefined
  private readonly quotaSubscribers = new Set<() => void>()
  private quotaSnapshot: HarnessQuotaSnapshot = { quotas: [] }
  private quotaProbe: Promise<HarnessQuotaSnapshot> | undefined
  private quotaTimer: ReturnType<typeof setInterval> | undefined
  private modelProjection!: ProjectionHandle<ModelSelectionProjectionState>
  private inboxProjection!: ProjectionHandle<InboxProjectionState>

  constructor(ctx: Context, config: HarnessRuntimeConfig = DEFAULT_HARNESS_RUNTIME_CONFIG) {
    super(ctx, 'harnessRuntime', { namespace: 'harness' })
    this.environmentCheckIntervalMs = config.environmentCheckIntervalMs
    this.modelRefreshIntervalMs = config.modelRefreshIntervalMs
    this.quotaRefreshIntervalMs = config.quotaRefreshIntervalMs
    this.quotaCliTimeoutMs = config.quotaCliTimeoutMs
    this.quotaProbeDeps = config.quotaProbeDeps
    this.limits = { requestTimeoutMs: config.acpRequestTimeoutMs ?? 30000, closeTimeoutMs: config.acpCloseTimeoutMs ?? 1500 }
    this.drivers = config.drivers !== undefined && config.drivers.length > 0 ? config.drivers : undefined
  }

  protected async [Service.init](): Promise<void> {
    await this.store.open(this.ctx)
    await this.configStore.open(this.ctx)
    this.modelProjection = await this.ctx.sessionProjections.register(modelSelectionProjectionDefinition)
    this.inboxProjection = await this.ctx.sessionProjections.register(driverInboxProjectionDefinition)

    const drivers = this.drivers ?? [
      new ClaudeCodeDriver(this.limits),
      new CodexDriver(this.limits),
      new AntigravityDriver(this.limits),
    ]

    // Expose optional tools/systemPrompt injections on DriverAgent scopes so
    // host plugins (such as CUA) that attach per-agent registrations on
    // `agent/created` succeed without making them required for minimal hosts.
    this.ctx.inject(['tools', 'systemPrompt'], (scopedCtx) => {
      this.agentScopeCtx = scopedCtx
      scopedCtx.effect(() => () => {
        if (this.agentScopeCtx === scopedCtx) this.agentScopeCtx = this.ctx
      }, 'harnessRuntime.agentScopeCtx')
    })

    for (const driver of drivers) {
      this.mountDriver(driver)
    }

    await this.nativeSync.start()
    this.ctx.on('workspace/session-archived', ({ sessionId }) => {
      this.trackBackgroundJob(this.nativeSync.mirrorArchive(sessionId, true, this.disposeAbort.signal))
    })
    this.ctx.on('workspace/session-unarchiving', ({ sessionId }) => {
      return this.nativeSync.mirrorArchive(sessionId, false, this.disposeAbort.signal)
    })
    this.ctx.effect(() => async () => {
      clearInterval(this.environmentTimer)
      this.environmentTimer = undefined
      clearInterval(this.modelTimer)
      this.modelTimer = undefined
      clearInterval(this.quotaTimer)
      this.quotaTimer = undefined
      this.disposeAbort.abort()
      for (const notify of [...this.environmentSubscribers]) notify()
      this.environmentSubscribers.clear()
      for (const notify of [...this.modelSubscribers]) notify()
      this.modelSubscribers.clear()
      for (const notify of [...this.quotaSubscribers]) notify()
      this.quotaSubscribers.clear()
      await this.nativeSync.close()
      await Promise.allSettled([...this.pendingBackgroundJobs])
      const handles = [...this.ownedHandles.values()]
      this.ownedHandles.clear()
      await Promise.allSettled(handles.map(h => h.dispose()))
      const factories = [...this.factories.values()]
      this.factories.clear()
      this.launchContextProviders.clear()
      await Promise.allSettled(factories.map(f => f.dispose()))
      await this.configStore.close()
      await this.store.close()
    }, 'harnessRuntime: dispose factories, handles, and binding store')
    this.startEnvironmentHeartbeat()
    this.startModelHeartbeat()
    this.startQuotaHeartbeat()
  }

  /**
   * Register a per-session launch context provider supplying extra environment
   * variables and prompt append instructions to external drivers.
   *
   * @param provider - callback returning launch context for a target Session.
   * @returns disposer unregistering the provider.
   */
  registerSessionContextProvider(provider: SessionLaunchContextProvider): () => void {
    this.launchContextProviders.add(provider)
    return () => {
      this.launchContextProviders.delete(provider)
    }
  }

  /**
   * Release the underlying external CLI/SDK session for an idle Session while
   * keeping its DSH Session and `driverSessionId` intact for later cold resume.
   *
   * @param sessionId - target Session identity.
   */
  async closeDriverSession(sessionId: SessionId): Promise<void> {
    const binding = this.store.get(sessionId)
    if (binding !== undefined) {
      const factory = this.factories.get(binding.harness)
      if (factory !== undefined) {
        await factory.closeDriverSession(sessionId)
        return
      }
    }
    await Promise.all([...this.factories.values()].map(f => f.closeDriverSession(sessionId)))
  }

  private resolveLaunchContext(
    sessionId: SessionId,
    harness: string,
    cwd: string,
  ): SessionLaunchContext {
    let mergedEnv: Record<string, string> | undefined
    let mergedMcpServers: Record<string, HarnessMcpServerConfig> | undefined
    // External sessions do not mount DSH presets, so append the Standard
    // progress-update and desktop file-link guidance to their own prompts.
    const instructions: string[] = [PROGRESS_UPDATE_GUIDANCE, FILE_LINK_GUIDANCE]
    for (const provider of this.launchContextProviders) {
      const next = provider({ sessionId, harness, cwd })
      if (next === undefined) continue
      if (next.env !== undefined) {
        mergedEnv = mergeHarnessEnv(mergedEnv ?? {}, next.env)
      }
      if (next.mcpServers !== undefined) {
        mergedMcpServers = { ...mergedMcpServers, ...next.mcpServers }
      }
      const trimmed = next.instructionsAppend?.trim()
      if (trimmed !== undefined && trimmed !== '') {
        instructions.push(trimmed)
      }
    }
    return {
      ...(mergedEnv === undefined ? {} : { env: mergedEnv }),
      ...(mergedMcpServers === undefined ? {} : { mcpServers: mergedMcpServers }),
      instructionsAppend: instructions.join('\n\n'),
    }
  }

  /**
   * Mount an additional external {@link HarnessDriver} as an independent {@link AgentFactory}.
   * @param driver - driver implementation to register on `ctx.agents`.
   * @returns disposer unregistering the factory.
   */
  mountDriver(driver: HarnessDriver): () => Promise<void> | void {
    const saved = this.configStore.getConfig(driver.id)
    if (saved !== undefined) {
      driver.configure?.(saved)
    }
    const factory = new DriverAgentFactory(
      this.ctx,
      driver,
      this.store,
      this.modelProjection,
      this.inboxProjection,
      (sessionId, harness, cwd) => this.resolveLaunchContext(sessionId, harness, cwd),
      () => this.agentScopeCtx,
    )
    this.factories.set(driver.id, factory)
    if (this.modelTimer !== undefined) {
      this.trackBackgroundJob(this.refreshModelCatalog(driver.id, factory))
    }
    const unregister = this.ctx.agents.registerFactory(driver.id, {
      factory,
      ownsSession: sessionId => factory.ownsSession(sessionId),
    })
    return this.ctx.effect(() => () => {
      this.factories.delete(driver.id)
      unregister()
      void factory.dispose()
    }, `harnessRuntime.mountDriver(${driver.id})`)
  }

  /**
   * List all available agent harnesses (Standard plus every mounted external driver).
   * @returns ordered harness descriptors for UI selectors.
   */
  @Remote
  listHarnesses(): Promise<readonly HarnessDescriptor[]> {
    const list: HarnessDescriptor[] = []
    if (this.ctx.agents.hasFactory(DEFAULT_AGENT_FACTORY)) {
      list.push(STANDARD_DESCRIPTOR)
    }
    for (const factory of this.factories.values()) {
      list.push({
        id: factory.driver.id,
        name: factory.driver.displayName,
        supportsPresets: false,
      })
    }
    return Promise.resolve(list)
  }

  /**
   * Probe local installation, CLI version, and authentication status for all
   * registered harnesses (Claude Code, Codex, Antigravity, and DSH Standard).
   * @returns environment readiness rows with wire-safe saved config for Settings and Onboarding.
   */
  @Remote
  checkEnvironments(): Promise<readonly HarnessEnvironmentStatus[]> {
    return this.probeEnvironments()
  }

  /**
   * Follow cached environment statuses. The stream yields the latest snapshot
   * immediately and again whenever the Host background probe completes; opening
   * Settings therefore never launches CLI probes.
   * @param signal - Client observation lifetime.
   * @returns Async stream of cached status snapshots.
   */
  @Remote({ mode: 'stream' })
  async *observeEnvironments(signal: AbortSignal): AsyncIterable<HarnessEnvironmentSnapshot> {
    let snapshot = this.environmentSnapshot
    let wake: (() => void) | undefined
    const notify = (): void => { wake?.() }
    const onAbort = (): void => { wake?.() }
    this.environmentSubscribers.add(notify)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    try {
      yield snapshot
      while (!signal.aborted && !this.isDisposed()) {
        if (snapshot !== this.environmentSnapshot) {
          snapshot = this.environmentSnapshot
          yield snapshot
          continue
        }
        await new Promise<void>((resolve) => {
          wake = resolve
          if (signal.aborted || this.isDisposed()) resolve()
        })
        wake = undefined
        if (snapshot !== this.environmentSnapshot) {
          snapshot = this.environmentSnapshot
          yield snapshot
        }
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.environmentSubscribers.delete(notify)
    }
  }

  /**
   * Follow cached model catalogs. The stream yields the latest snapshot
   * immediately and again whenever the Host background refresh completes;
   * opening the composer therefore never launches CLI discovery.
   * @param signal - Client observation lifetime.
   * @returns Async stream of cached model catalog snapshots.
   */
  @Remote({ mode: 'stream' })
  async *observeModels(signal: AbortSignal): AsyncIterable<HarnessModelCatalogSnapshot> {
    let snapshot = this.modelSnapshot
    let wake: (() => void) | undefined
    const notify = (): void => { wake?.() }
    const onAbort = (): void => { wake?.() }
    this.modelSubscribers.add(notify)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    try {
      yield snapshot
      while (!signal.aborted && !this.isDisposed()) {
        if (snapshot !== this.modelSnapshot) {
          snapshot = this.modelSnapshot
          yield snapshot
          continue
        }
        await new Promise<void>((resolve) => {
          wake = resolve
          if (signal.aborted || this.isDisposed()) resolve()
        })
        wake = undefined
        if (snapshot !== this.modelSnapshot) {
          snapshot = this.modelSnapshot
          yield snapshot
        }
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.modelSubscribers.delete(notify)
    }
  }

  /**
   * Force a fresh read-only quota probe across all mounted external harnesses
   * (Claude Code, Codex, Antigravity) and publish the updated snapshot.
   * @returns Latest quota snapshot across all external harnesses.
   */
  @Remote
  refreshQuotas(): Promise<HarnessQuotaSnapshot> {
    return this.probeQuotas()
  }

  /**
   * Follow cached quota snapshots for all external harnesses. Yields the latest
   * snapshot immediately and again whenever background or manual refreshes complete.
   * @param signal - Client observation lifetime.
   * @returns Async stream of cached quota snapshots.
   */
  @Remote({ mode: 'stream' })
  async *observeQuotas(signal: AbortSignal): AsyncIterable<HarnessQuotaSnapshot> {
    let snapshot = this.quotaSnapshot
    let wake: (() => void) | undefined
    const notify = (): void => { wake?.() }
    const onAbort = (): void => { wake?.() }
    this.quotaSubscribers.add(notify)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    try {
      yield snapshot
      while (!signal.aborted && !this.isDisposed()) {
        if (snapshot !== this.quotaSnapshot) {
          snapshot = this.quotaSnapshot
          yield snapshot
          continue
        }
        await new Promise<void>((resolve) => {
          wake = resolve
          if (signal.aborted || this.isDisposed()) resolve()
        })
        wake = undefined
        if (snapshot !== this.quotaSnapshot) {
          snapshot = this.quotaSnapshot
          yield snapshot
        }
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.quotaSubscribers.delete(notify)
    }
  }

  private startQuotaHeartbeat(): void {
    this.trackBackgroundJob(this.probeQuotas().then(() => {}))
    this.quotaTimer = setInterval(() => {
      if (this.isDisposed()) return
      this.trackBackgroundJob(this.probeQuotas().then(() => {}))
    }, this.quotaRefreshIntervalMs)
    this.quotaTimer.unref()
  }

  private probeQuotas(): Promise<HarnessQuotaSnapshot> {
    if (this.quotaProbe !== undefined) return this.quotaProbe
    const targets: QuotaHarnessTarget[] = []
    for (const factory of this.factories.values()) {
      const cfg = this.configStore.getConfig(factory.driver.id)
      targets.push({
        id: factory.driver.id,
        name: factory.driver.displayName,
        ...(cfg === undefined ? {} : { config: cfg }),
      })
    }
    const previous = new Map<string, HarnessQuotaStatus>(
      this.quotaSnapshot.quotas.map(item => [item.harness, item]),
    )
    const quotaDeps: QuotaProbeDeps = this.quotaProbeDeps === undefined
      ? { cliTimeoutMs: this.quotaCliTimeoutMs }
      : this.quotaProbeDeps.cliTimeoutMs !== undefined || this.quotaProbeDeps.timeoutMs !== undefined
        ? this.quotaProbeDeps
        : { ...this.quotaProbeDeps, cliTimeoutMs: this.quotaCliTimeoutMs }
    const pending = collectHarnessQuotas(targets, previous, quotaDeps, this.disposeAbort.signal)
      .then((quotas) => {
        const snapshot: HarnessQuotaSnapshot = { quotas, checkedAt: Date.now() }
        if (!this.isDisposed()) {
          this.quotaSnapshot = snapshot
          for (const notify of [...this.quotaSubscribers]) notify()
        }
        return snapshot
      })
      .finally(() => {
        if (this.quotaProbe === pending) {
          this.quotaProbe = undefined
        }
      })
    this.quotaProbe = pending
    return pending
  }

  private startEnvironmentHeartbeat(): void {
    this.trackBackgroundJob(this.probeEnvironments())
    this.environmentTimer = setInterval(() => {
      if (this.isDisposed()) return
      this.trackBackgroundJob(this.probeEnvironments())
    }, this.environmentCheckIntervalMs)
    this.environmentTimer.unref()
  }

  private startModelHeartbeat(): void {
    this.refreshAllModels()
    this.modelTimer = setInterval(() => {
      if (this.isDisposed()) return
      this.refreshAllModels()
    }, this.modelRefreshIntervalMs)
    this.modelTimer.unref()
  }

  private refreshAllModels(): void {
    for (const [harness, factory] of this.factories) {
      this.trackBackgroundJob(this.refreshModelCatalog(harness, factory))
    }
  }

  private collectEnvironmentStatuses(): Promise<readonly HarnessEnvironmentStatus[]> {
    const probes: Promise<HarnessEnvironmentStatus>[] = []
    for (const factory of this.factories.values()) {
      probes.push(this.probeExternalDriver(factory.driver))
    }
    if (this.ctx.agents.hasFactory(DEFAULT_AGENT_FACTORY)) {
      probes.push(this.probeStandard())
    }
    return Promise.all(probes)
  }

  private probeEnvironments(): Promise<readonly HarnessEnvironmentStatus[]> {
    if (this.environmentProbe !== undefined) return this.environmentProbe
    const generation = this.environmentGeneration
    const pending = this.collectEnvironmentStatuses().then((statuses) => {
      if (!this.isDisposed() && generation === this.environmentGeneration) {
        this.publishEnvironmentStatuses(statuses)
      }
      return statuses
    }).finally(() => {
      if (this.environmentProbe === pending) {
        this.environmentProbe = undefined
      }
    })
    this.environmentProbe = pending
    return pending
  }

  private publishEnvironmentStatuses(statuses: readonly HarnessEnvironmentStatus[]): void {
    this.environmentSnapshot = { statuses, checkedAt: Date.now() }
    for (const notify of [...this.environmentSubscribers]) notify()
  }

  private publishEnvironmentRow(row: HarnessEnvironmentStatus): void {
    if (this.isDisposed()) return
    const current = this.environmentSnapshot
    const existing = current.statuses.some(item => item.id === row.id)
    const statuses = existing
      ? current.statuses.map(item => (item.id === row.id ? row : item))
      : [...current.statuses, row]
    this.publishEnvironmentStatuses(statuses)
  }

  /**
   * Save per-harness configuration overrides, apply them live to the mounted driver
   * (or native DeepSeek credentials for Standard), clear cached models, and immediately re-probe.
   * @param update - user configuration changes from Settings or Onboarding.
   * @returns refreshed environment status for the updated harness.
   */
  @Remote
  async saveConfig(update: HarnessConfigUpdate): Promise<HarnessEnvironmentStatus> {
    if (update.harness === DEFAULT_AGENT_FACTORY) {
      if (!this.ctx.agents.hasFactory(DEFAULT_AGENT_FACTORY)) {
        throw new RemoteError('harness/not-found', `unknown harness "${update.harness}"`, {
          harness: update.harness,
        })
      }
      this.environmentGeneration += 1
      const ref = this.resolveDeepSeekApiKeyRef()
      const credentials = this.ctx.get('credentials') as MinimalCredentialsService | undefined
      if (ref !== undefined && credentials !== undefined) {
        if (update.clearApiKey === true) {
          await credentials.delete?.(ref)
        } else if (update.apiKey !== undefined && update.apiKey.trim() !== '') {
          await credentials.set?.(ref, update.apiKey.trim())
        }
      }
      this.environmentGeneration += 1
      const row = await this.probeStandard()
      this.publishEnvironmentRow(row)
      return row
    }

    const factory = this.factories.get(update.harness)
    if (factory === undefined) {
      throw new RemoteError('harness/not-found', `unknown external harness "${update.harness}"`, {
        harness: update.harness,
      })
    }
    this.environmentGeneration += 1
    const next = await this.configStore.updateConfig(update)
    factory.driver.configure?.(next)
    this.environmentGeneration += 1
    this.invalidateModelCache(update.harness)
    this.trackBackgroundJob(this.refreshModelCatalog(update.harness, factory))
    this.trackBackgroundJob(this.probeQuotas().then(() => {}))
    const row = await this.probeExternalDriver(factory.driver)
    this.publishEnvironmentRow(row)
    return row
  }

  /**
   * Reset all user overrides for one harness back to auto-detection and re-probe.
   * @param harness - target harness factory identifier.
   * @returns refreshed environment status after reset.
   */
  @Remote
  async resetConfig(harness: string): Promise<HarnessEnvironmentStatus> {
    if (harness === DEFAULT_AGENT_FACTORY) {
      this.environmentGeneration += 1
      const ref = this.resolveDeepSeekApiKeyRef()
      const credentials = this.ctx.get('credentials') as MinimalCredentialsService | undefined
      if (ref !== undefined) {
        await credentials?.delete?.(ref)
      }
      this.environmentGeneration += 1
      const row = await this.probeStandard()
      this.publishEnvironmentRow(row)
      return row
    }
    const factory = this.factories.get(harness)
    if (factory === undefined) {
      throw new RemoteError('harness/not-found', `unknown external harness "${harness}"`, { harness })
    }
    this.environmentGeneration += 1
    await this.configStore.resetConfig(harness)
    factory.driver.configure?.({})
    this.environmentGeneration += 1
    this.invalidateModelCache(harness)
    this.trackBackgroundJob(this.refreshModelCatalog(harness, factory))
    this.trackBackgroundJob(this.probeQuotas().then(() => {}))
    const row = await this.probeExternalDriver(factory.driver)
    this.publishEnvironmentRow(row)
    return row
  }

  /**
   * Read whether the multi-agent first-run setup wizard has been completed.
   * @returns onboarding completion status.
   */
  @Remote
  getOnboardingState(): Promise<HarnessOnboardingState> {
    return Promise.resolve({ completed: this.configStore.isOnboardingCompleted() })
  }

  /**
   * Mark the multi-agent first-run setup wizard as completed so it does not reopen automatically.
   * @returns updated onboarding state.
   */
  @Remote
  async completeOnboarding(): Promise<HarnessOnboardingState> {
    await this.configStore.setOnboardingCompleted(true)
    return { completed: true }
  }

  private resolveDeepSeekApiKeyRef(): string | undefined {
    const settings = this.ctx.get('settings') as MinimalSettingsService | undefined
    const namespaces = settings?.describe?.().namespaces
    if (namespaces !== undefined) {
      const deepseek = namespaces.find(ns => ns.ns === 'llm-deepseek')
      const ref = deepseek?.value?.['apiKeyEnv']
      if (typeof ref === 'string' && ref !== '') return ref
    }
    return 'DEEPSEEK_API_KEY'
  }

  private async probeExternalDriver(driver: HarnessDriver): Promise<HarnessEnvironmentStatus> {
    const config = toConfigView(this.configStore.getConfig(driver.id))
    if (driver.diagnose === undefined) {
      return {
        id: driver.id,
        name: driver.displayName,
        status: 'ready',
        authenticated: true,
        detail: 'Driver mounted',
        config,
      }
    }
    const ac = new AbortController()
    const onDispose = (): void => { ac.abort() }
    if (this.isDisposed()) ac.abort()
    else this.disposeAbort.signal.addEventListener('abort', onDispose, { once: true })
    const timer = setTimeout(() => { ac.abort() }, ENVIRONMENT_PROBE_TIMEOUT_MS)
    try {
      const diag = await driver.diagnose(ac.signal)
      return {
        id: driver.id,
        name: driver.displayName,
        status: diag.status,
        ...(diag.executablePath === undefined ? {} : { executablePath: diag.executablePath }),
        ...(diag.version === undefined ? {} : { version: diag.version }),
        ...(diag.authenticated === undefined ? {} : { authenticated: diag.authenticated }),
        ...(diag.detail === undefined ? {} : { detail: diag.detail }),
        ...(diag.hint === undefined ? {} : { hint: diag.hint }),
        ...(diag.commandHint === undefined ? {} : { commandHint: diag.commandHint }),
        ...(diag.rawError === undefined ? {} : { rawError: diag.rawError }),
        config,
      }
    } catch (error: unknown) {
      const raw = errorChain(error)
      return {
        id: driver.id,
        name: driver.displayName,
        status: 'error',
        authenticated: false,
        detail: raw.split('\n')[0]?.trim().slice(0, 200) || 'Probe failed',
        rawError: raw,
        config,
      }
    } finally {
      clearTimeout(timer)
      this.disposeAbort.signal.removeEventListener('abort', onDispose)
    }
  }

  private async probeStandard(): Promise<HarnessEnvironmentStatus> {
    const ref = this.resolveDeepSeekApiKeyRef()
    const credentials = this.ctx.get('credentials') as MinimalCredentialsService | undefined
    let standardConfig: HarnessConfigView = { hasApiKey: false }
    if (ref !== undefined && credentials?.describe !== undefined) {
      let info: { configured?: boolean; masked?: string } | undefined
      try {
        info = await credentials.describe(ref)
      } catch (_credentialsUnavailable: unknown) {
        // Credential store is optional in minimal test harnesses.
      }
      if (info !== undefined) {
        standardConfig = {
          hasApiKey: info.configured === true,
          ...(typeof info.masked === 'string' && info.masked !== '' ? { apiKeyPreview: info.masked } : {}),
        }
      }
    }
    const llm = this.ctx.get('llm') as
      { listProviders: () => readonly { id: string }[]; listModels: (provider: string) => Promise<readonly unknown[]> }
      | undefined
    if (llm === undefined) {
      return {
        id: STANDARD_DESCRIPTOR.id,
        name: STANDARD_DESCRIPTOR.name,
        status: 'needs-auth',
        authenticated: false,
        detail: 'No native LLM providers mounted',
        hint: 'Enter a DeepSeek API key below, or open Settings → Models / Account.',
        config: standardConfig,
      }
    }
    const providers = llm.listProviders()
    let modelCount = 0
    for (const p of providers) {
      try {
        const list = await llm.listModels(p.id)
        modelCount += list.length
      } catch {
        // Unconfigured providers reject listModels until credentials are saved; count remaining providers.
        continue
      }
    }
    if (modelCount > 0) {
      return {
        id: STANDARD_DESCRIPTOR.id,
        name: STANDARD_DESCRIPTOR.name,
        status: 'ready',
        authenticated: true,
        detail: `${providers.length} provider(s) · ${modelCount} model(s) configured`,
        config: standardConfig,
      }
    }
    return {
      id: STANDARD_DESCRIPTOR.id,
      name: STANDARD_DESCRIPTOR.name,
      status: 'needs-auth',
      authenticated: false,
      detail: 'No native DSH models configured yet',
      hint: 'Enter a DeepSeek API key below, or configure additional providers under Settings → Models.',
      config: standardConfig,
    }
  }

  /**
   * Query which harness owns a given Session (live or persisted).
   * @param sessionId - target Session identity.
   * @returns harness descriptor owning the Session (`standard` when not externally bound).
   */
  @Remote
  sessionHarness(sessionId: SessionId): Promise<HarnessSessionInfo> {
    const binding = this.store.get(sessionId)
    if (binding !== undefined) {
      const factory = this.factories.get(binding.harness)
      return Promise.resolve({
        sessionId,
        harness: binding.harness,
        name: factory?.driver.displayName ?? binding.harness,
        supportsPresets: false,
      })
    }
    return Promise.resolve({
      sessionId,
      harness: STANDARD_DESCRIPTOR.id,
      name: STANDARD_DESCRIPTOR.name,
      supportsPresets: true,
    })
  }

  /**
   * Return all persisted and cached SessionId-to-harness bindings for sidebar badges.
   * @returns Map from DSH SessionId to external harness factory id.
   */
  @Remote
  listSessionHarnesses(): Promise<Readonly<Record<string, string>>> {
    return Promise.resolve(this.store.listAll())
  }

  /**
   * Discover models offered by one external harness driver (never touches `ctx.llm`).
   * @param harness - external driver id (`claude-code`, `codex`, `antigravity`).
   * @returns driver-owned model list and default selection.
   */
  @Remote
  async listModels(harness: string): Promise<HarnessModelCatalogResult> {
    const factory = this.factories.get(harness)
    if (factory === undefined) {
      throw new RemoteError('harness/not-found', `unknown external harness "${harness}"`, { harness })
    }
    const cached = this.modelCache.get(harness)
    if (cached !== undefined) {
      if (cached.expiresAt <= Date.now()) {
        // Stale-While-Revalidate: serve cached catalog immediately while refreshing asynchronously.
        this.trackBackgroundJob(this.refreshModelCatalog(harness, factory))
      }
      return cached.result
    }
    return this.refreshModelCatalog(harness, factory)
  }

  /**
   * Refresh one external harness model catalog immediately, independent of the
   * background heartbeat. The result is published to observing Clients.
   * @param harness - external driver id (`claude-code`, `codex`, `antigravity`).
   * @returns refreshed driver-owned model list; the previous good catalog is kept on failure.
   */
  @Remote
  async refreshModels(harness: string): Promise<HarnessModelCatalogResult> {
    const factory = this.factories.get(harness)
    if (factory === undefined) {
      throw new RemoteError('harness/not-found', `unknown external harness "${harness}"`, { harness })
    }
    return this.refreshModelCatalog(harness, factory)
  }

  private isDisposed(): boolean {
    return this.disposeAbort.signal.aborted
  }

  private invalidateModelCache(harness: string): void {
    this.modelCache.delete(harness)
    this.modelInflight.delete(harness)
    this.modelCacheVersion.set(harness, (this.modelCacheVersion.get(harness) ?? 0) + 1)
    this.publishModelCatalogs()
  }

  private publishModelCatalogs(): void {
    const catalogs: Record<string, HarnessModelCatalogResult> = {}
    for (const [harness, cached] of this.modelCache) {
      catalogs[harness] = cached.result
    }
    this.modelSnapshot = { catalogs, checkedAt: Date.now() }
    for (const notify of [...this.modelSubscribers]) notify()
  }

  private trackBackgroundJob(job: Promise<unknown>): void {
    const tracked = job.then(
      () => {},
      (error: unknown) => {
        this.ctx.logger.warn(`harnessRuntime: background job failed: ${errorChain(error)}`)
      },
    ).finally(() => {
      this.pendingBackgroundJobs.delete(tracked)
    })
    this.pendingBackgroundJobs.add(tracked)
  }

  private refreshModelCatalog(harness: string, factory: DriverAgentFactory): Promise<HarnessModelCatalogResult> {
    const existing = this.modelInflight.get(harness)
    if (existing !== undefined) return existing
    const version = this.modelCacheVersion.get(harness) ?? 0
    const pending = (async (): Promise<HarnessModelCatalogResult> => {
      if (this.isDisposed()) {
        return { harness, models: [] }
      }
      const ac = new AbortController()
      const onDisposeAbort = (): void => { ac.abort() }
      this.disposeAbort.signal.addEventListener('abort', onDisposeAbort, { once: true })
      const timer = setTimeout(() => { ac.abort() }, MODEL_FETCH_TIMEOUT_MS)
      let result: HarnessModelCatalogResult
      try {
        const catalog = await factory.driver.models(ac.signal)
        const models = catalog.models.map(m => ({
          id: m.id,
          name: m.name,
          ...(m.description === undefined ? {} : { description: m.description }),
          ...(m.default === undefined ? {} : { default: m.default }),
          ...(m.reasoning === undefined ? {} : { reasoning: m.reasoning }),
          ...(m.contextWindow === undefined ? {} : { contextWindow: m.contextWindow }),
        }))
        const defaultModel = catalog.default?.model ?? models.find(m => m.default === true)?.id ?? models[0]?.id
        result = {
          harness,
          models,
          ...(defaultModel === undefined ? {} : { defaultModel }),
          ...(catalog.error === undefined ? {} : { error: catalog.error }),
        }
      } catch (error: unknown) {
        result = {
          harness,
          models: [],
          error: error instanceof HarnessError ? error.message : errorChain(error),
        }
      } finally {
        clearTimeout(timer)
        this.disposeAbort.signal.removeEventListener('abort', onDisposeAbort)
      }
      const versionCurrent = (this.modelCacheVersion.get(harness) ?? 0) === version
      if (versionCurrent && !this.isDisposed()) {
        const previous = this.modelCache.get(harness)?.result
        const stored = result.error !== undefined && previous && previous.models.length > 0
          ? { ...previous, error: result.error } : result
        const ttl = stored.error === undefined ? MODEL_CACHE_TTL_MS : MODEL_ERROR_RETRY_MS
        this.modelCache.set(harness, { result: stored, expiresAt: Date.now() + ttl })
        this.publishModelCatalogs()
        result = stored
      }
      return result
    })().finally(() => {
      if (this.modelInflight.get(harness) === pending) {
        this.modelInflight.delete(harness)
      }
    })
    this.modelInflight.set(harness, pending)
    return pending
  }

  /**
   * Record a model selection on an external-harness Session (without going through `ctx.llm`).
   * @param request - Session identity and driver-local model id.
   * @returns recorded model selection.
   */
  @Remote
  async selectModel(request: HarnessSelectModelRequest): Promise<HarnessSelectModelResult> {
    const binding = this.store.get(request.sessionId)
    if (binding === undefined || !this.factories.has(binding.harness)) {
      throw new RemoteError('harness/not-external', `session "${request.sessionId}" is not owned by an external harness`, {
        sessionId: request.sessionId,
      })
    }
    const catalog = await this.listModels(binding.harness)
    const selected = catalog.models.find(item => item.id === request.model)
    if (!selected || (request.reasoningEffort !== undefined
      && !selected.reasoning?.efforts.some(effort => effort.id === request.reasoningEffort))) {
      throw new RemoteError('harness/model', 'Refresh models and select an available model and reasoning effort.', { harness: binding.harness })
    }
    let agent = this.ctx.agents.get(request.sessionId)
    if (agent === undefined) {
      const handle = await this.ctx.agents.resume({
        resumeSessionId: request.sessionId,
        factory: binding.harness,
      })
      this.trackHandle(handle)
      agent = handle.agent
    }
    const reasoningEffort = request.reasoningEffort === undefined
      ? undefined
      : brandString<ReasoningEffortId>(request.reasoningEffort)
    agent.model.select({
      provider: binding.harness,
      model: request.model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    })
    return {
      provider: binding.harness,
      model: request.model,
      ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
    }
  }

  /**
   * Create a fresh external-harness Session in a workspace, optionally detaching the blank placeholder it replaces.
   * The replaced Session stays live until the Client discards it with {@link disposeBlankSession}, after carrying its draft.
   * @param request - target harness, workspace/cwd, and optional blank placeholder Session to detach.
   * @returns created live Session identity and owning harness.
   */
  @Remote
  async switchBlankSession(request: HarnessSwitchRequest): Promise<HarnessSwitchResult> {
    const factory = this.factories.get(request.harness)
    if (factory === undefined) {
      throw new RemoteError('harness/not-found', `unknown external harness "${request.harness}"`, {
        harness: request.harness,
      })
    }

    const workspaces = this.ctx.get('workspaceRegistry')
    const workspace = request.workspaceId !== undefined ? workspaces?.get(request.workspaceId) : undefined
    if (request.workspaceId !== undefined && workspace === undefined) {
      throw new RemoteError('workspace/not-found', `workspace "${request.workspaceId}" not found`, {
        workspaceId: request.workspaceId,
      })
    }

    // Refuse to replace a session that already started a conversation.
    if (request.replaceSessionId !== undefined) {
      const liveReplaced = this.ctx.sessions.get(request.replaceSessionId)
      if (liveReplaced !== undefined && this.ctx.agents.turnBoundaryOf(liveReplaced).lastTurn > 0) {
        throw new RemoteError('harness/session-started', 'cannot switch harness after the first turn', {
          sessionId: request.replaceSessionId,
        })
      }
    }

    const workspacePath = workspace !== undefined && workspaces !== undefined
      ? workspaces.environments.mainDirectory(workspace.defaultEnvironmentId)
      : undefined
    const rawCwd = workspacePath
      ?? request.cwd
      ?? (request.replaceSessionId !== undefined ? this.ctx.sessions.get(request.replaceSessionId)?.header.cwd : undefined)
      ?? process.cwd()
    await mkdir(rawCwd, { recursive: true })
    const cwd = await realpath(rawCwd)

    // Read default model from cache without blocking session creation; warm stale/cold catalogs asynchronously.
    const cachedCatalog = this.modelCache.get(request.harness)
    if (cachedCatalog === undefined || cachedCatalog.expiresAt <= Date.now()) {
      this.trackBackgroundJob(this.refreshModelCatalog(request.harness, factory))
    }
    const defaultModel = cachedCatalog?.result.defaultModel

    const sessionId = brandString<SessionId>(`session-${randomUUID()}`)
    const handle = await this.ctx.agents.create({
      sessionId,
      factory: request.harness,
      meta: { cwd },
      agentOptions: defaultModel === undefined ? {} : { provider: request.harness, model: defaultModel },
    })
    this.trackHandle(handle)
    if (defaultModel !== undefined) {
      handle.agent.model.select({ provider: request.harness, model: defaultModel })
    }

    if (workspace !== undefined) {
      await workspace.attachSession(sessionId)
      if (request.replaceSessionId !== undefined && request.replaceSessionId !== sessionId) {
        await workspace.detachSession(request.replaceSessionId).catch(() => {})
      }
    }

    return { sessionId, harness: request.harness }
  }

  /**
   * Detach an unused blank external-harness Session from its workspace without discarding it, so the Client can
   * carry its draft to the replacement and then discard it with {@link disposeBlankSession}.
   * @param sessionId - blank external-harness Session identity.
   * @param workspaceId - optional workspace to detach from.
   */
  @Remote
  async detachBlankSession(sessionId: SessionId, workspaceId?: WorkspaceId): Promise<void> {
    const live = this.ctx.sessions.get(sessionId)
    if (live !== undefined && this.ctx.agents.turnBoundaryOf(live).lastTurn > 0) return
    if (workspaceId !== undefined) {
      const workspace = this.ctx.get('workspaceRegistry')?.get(workspaceId)
      await workspace?.detachSession(sessionId).catch(() => {})
    }
  }

  /**
   * Discard an unused blank external-harness Session after its draft was carried to the replacement Session.
   * Sessions that have already started a turn stay unchanged.
   * @param sessionId - blank placeholder Session identity.
   */
  @Remote
  async disposeBlankSession(sessionId: SessionId): Promise<void> {
    const live = this.ctx.sessions.get(sessionId)
    if (live !== undefined && this.ctx.agents.turnBoundaryOf(live).lastTurn > 0) return
    await this.disposeOwnedBlank(sessionId)
  }

  private requireHistoryOwner(): void {
    if (principalOf(this.ctx.invocation) !== undefined) {
      throw new RemoteError('harness/history', 'owner only', { reason: 'owner' })
    }
  }

  /** Discover local conversations for the host owner.
   * @returns titles and available workspace destinations.
   */
  @Remote
  async nativeHistory(): Promise<NativeLibrary> {
    this.requireHistoryOwner()
    return this.nativeSync.list()
  }

  /** Fork a native conversation into an independent Mesh session.
   * @param key - source selected from the local catalog.
   * @param workspaceId - destination chosen by the owner.
   * @returns the Mesh session to open.
   */
  @Remote
  async followNative(key: string, workspaceId: WorkspaceId): Promise<SessionId> {
    this.requireHistoryOwner()
    return this.nativeSync.importThread(key, workspaceId)
  }

  private trackHandle(handle: AgentHandle): void {
    const id = handle.agent.id
    this.ownedHandles.set(id, handle)
    const stop = this.ctx.on('agent/disposed', ({ agent }) => {
      if (agent.id !== id) return
      stop()
      this.ownedHandles.delete(id)
    })
  }

  private async disposeOwnedBlank(sessionId: SessionId): Promise<void> {
    const handle = this.ownedHandles.get(sessionId)
    if (handle !== undefined) {
      this.ownedHandles.delete(sessionId)
      this.trackBackgroundJob(handle.dispose())
    }
    await this.store.delete(sessionId).catch(() => {})
  }
}

export default HarnessRuntimeService
