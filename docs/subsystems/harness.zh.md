# Mesh 会话

[English](harness.md) | 中文

[引擎包](../../packages/harness/README.zh.md)让外部会话与 Standard 并行运行。已注册的工厂管理各自的 DSH 会话。外部服务器管理模型、工具与历史。

<a id="drivers"></a>
## 驱动与身份

`HarnessDriver` 在指定工作区新建或恢复会话。`HarnessSwitchRequest` 替换空白对话，`HarnessSwitchResult` 标识目标。`HarnessDescriptor` 标识已注册的工厂，`HarnessSessionInfo` 指明具体对话的归属。`SessionLaunchContextProvider` 提供环境变量、MCP 启动参数和指令。Mesh 将追加指令记录为开发者消息，并为每个会话提供独立的 `dshm` 身份。

<a id="configuration"></a>
## 配置与探测

`HarnessConfigUpdate` 更新可执行文件路径、凭据、默认模型或环境。`HarnessEnvironmentSnapshot` 发布各驱动最新的 `HarnessEnvironmentStatus`。就绪的适配器可以响应 ACP 探测。缺少 `authenticated` 表示服务端没有确认认证状态。`HarnessOnboardingState` 单独记录是否已完成引导。

<a id="models"></a>
## 模型与思考级别

`HarnessModelCatalogSnapshot` 包含各驱动的 `HarnessModelCatalogResult`。刷新失败时可能同时返回上次的目录与错误。`HarnessSelectModelRequest` 指定会话、模型和可选的思考级别。`HarnessSelectModelResult` 确认已记录下轮选择。客户端在提交下轮提示前还会核对实时控制项。

<a id="permissions"></a>
## 权限

每个外部会话把当前生效的 DSH 权限预设映射为驱动原生权限模式。预设变更通过 `mode` 控件更新存活的 ACP 会话。Antigravity 的完全访问沙箱是进程启动参数，因此切换进入或离开完全访问会重启其进程；进行中的轮次会被中断，并以一条 `harness-permission-change` 上下文消息恢复执行。

<a id="history"></a>
## 已保存的对话

`NativeLibrary` 列出可导入对话、目标工作区与不可用的适配器。已保存的绑定由驱动名和外部会话标识组成。Mesh 使用该标识恢复会话，失败时报告错误。导入需要独立分叉。旧数据转换失败会阻止向源会话发送新提示。若适配器不支持归档，归档仅在 Mesh 本地生效。

<a id="coordination"></a>
## 任务协作

`MeshConfigUpdate` 更改生效中的 `MeshConfig`。每条 `MeshIpcCommand` 均以会话身份授权。`MeshDispatch` 关联工作会话与任务。提问唤醒协调者，回复唤醒工作会话。成功完成任务必须通过 `done` 明确上报。静默退出或错误可触发升级处理。交接单独投递消息。订阅者通过 `MeshSessionOverview` 获取单个会话的概览，通过 `MeshSidebarTopology` 获取侧栏关系。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxharnessmesh--meshservice"></a>

### `ctx.harnessMesh` — `MeshService`

Host Cordis service coordinating cross-harness delegation, wakeups, Watchdog, and `mesh` Remotes.

```ts cordis-catalog
/**
 * Whether Mesh orchestration is enabled in persisted settings.
 * @returns True when Mesh injection and commands are enabled.
 */
isEnabled(): boolean

/**
 * Subscribe to live changes of the Mesh `enabled` toggle.
 * @param listener - Invoked whenever persisted `enabled` changes.
 * @returns Disposer removing the listener.
 */
onEnabledChange(listener: (enabled: boolean) => void): () => void

/**
 * Issue or return the per-session bearer token for IPC authentication.
 * @param sessionId - Target Session identity.
 * @returns Stable bearer token for this Host lifetime.
 */
tokenForSession(sessionId: SessionId): string

/**
 * Format the compact ~70-token capability card for prompt injection.
 * @returns Prompt card listing `dshm` commands and registered engines.
 */
capabilityCard(): string

/**
 * Execute one Mesh command from either the `dshm` CLI socket or native Standard tools.
 * @param callerSessionId - Authenticated calling Session identity.
 * @param command - Parsed Mesh command payload.
 * @returns Command-specific structured result.
 */
async executeCommand(callerSessionId: SessionId, command: MeshIpcCommand): Promise<unknown>

/**
 * Read the current Mesh overview snapshot for one Session (as coordinator and/or worker).
 * @param sessionId - Target Session identity.
 * @returns Current Mesh session overview.
 */
@Remote getOverview(sessionId: SessionId): Promise<MeshSessionOverview>

/**
 * Stream live Mesh overview updates for one Session whenever relevant state changes.
 * @param sessionId - Target Session identity.
 * @param signal - Stream cancellation signal.
 * @returns Async stream starting with the initial snapshot followed by incremental updates.
 */
@Remote({ mode: 'stream' }) async *observeOverview(sessionId: SessionId, signal: AbortSignal): AsyncIterable<MeshSessionOverview>

/**
 * Stop and fence an active worker Dispatch from the UI.
 * @param dispatchId - Dispatch identity to stop.
 * @param reason - Optional diagnostic stop reason.
 * @returns Updated Dispatch record.
 */
@Remote async stopDispatch(dispatchId: string, reason?: string): Promise<MeshDispatch>

/**
 * Detach a worker Session from parent escalation/reporting so the user owns it standalone.
 * @param dispatchId - Target Dispatch identity.
 * @returns Updated Dispatch record.
 */
@Remote async detachDispatch(dispatchId: string): Promise<MeshDispatch>

/**
 * Read persisted Mesh configuration.
 * @returns Current persisted or default Mesh configuration.
 */
@Remote getConfig(): Promise<MeshConfig>

/**
 * Read the current Mesh sidebar hierarchy configuration and active parent-child edges.
 * @returns Current sidebar layout topology snapshot.
 */
@Remote getSidebarTopology(): Promise<MeshSidebarTopology>

/**
 * Stream live Mesh sidebar topology updates whenever settings or non-detached dispatches change.
 * @param signal - Stream cancellation signal.
 * @returns Async stream starting with the current topology followed by structural changes.
 */
@Remote({ mode: 'stream' }) async *observeSidebarTopology(signal: AbortSignal): AsyncIterable<MeshSidebarTopology>

/**
 * Validate, persist, and apply Mesh configuration updates live.
 * @param update - Partial configuration fields to update.
 * @returns Updated Mesh configuration.
 */
@Remote async saveConfig(update: MeshConfigUpdate): Promise<MeshConfig>
```

Types: [MeshConfig](harness.zh.md#coordination) · [MeshConfigUpdate](harness.zh.md#coordination) · [MeshDispatch](harness.zh.md#coordination) · [MeshIpcCommand](harness.zh.md#coordination) · [MeshSessionOverview](harness.zh.md#coordination) · [MeshSidebarTopology](harness.zh.md#coordination) · [SessionId](core.zh.md)

Source: [`packages/harness/mesh/src/index.ts`](../../packages/harness/mesh/src/index.ts)

<a id="ctxharnessruntime--harnessruntimeservice"></a>

### `ctx.harnessRuntime` — `HarnessRuntimeService`

Host service mounting independent external HarnessDriver AgentFactories and `harness` Remotes.

```ts cordis-catalog
/**
 * Register a per-session launch context provider supplying extra environment
 * variables and prompt append instructions to external drivers.
 *
 * @param provider - callback returning launch context for a target Session.
 * @returns disposer unregistering the provider.
 */
registerSessionContextProvider(provider: SessionLaunchContextProvider): () => void

/**
 * Release the underlying external CLI/SDK session for an idle Session while
 * keeping its DSH Session and `driverSessionId` intact for later cold resume.
 *
 * @param sessionId - target Session identity.
 */
async closeDriverSession(sessionId: SessionId): Promise<void>

/**
 * Mount an additional external {@link HarnessDriver} as an independent {@link AgentFactory}.
 * @param driver - driver implementation to register on `ctx.agents`.
 * @returns disposer unregistering the factory.
 */
mountDriver(driver: HarnessDriver): () => Promise<void> | void

/**
 * List all available agent harnesses (Standard plus every mounted external driver).
 * @returns ordered harness descriptors for UI selectors.
 */
@Remote listHarnesses(): Promise<readonly HarnessDescriptor[]>

/**
 * Probe local installation, CLI version, and authentication status for all
 * registered harnesses (Claude Code, Codex, Antigravity, and DSH Standard).
 * @returns environment readiness rows with wire-safe saved config for Settings and Onboarding.
 */
@Remote checkEnvironments(): Promise<readonly HarnessEnvironmentStatus[]>

/**
 * Follow cached environment statuses. The stream yields the latest snapshot
 * immediately and again whenever the Host background probe completes; opening
 * Settings therefore never launches CLI probes.
 * @param signal - Client observation lifetime.
 * @returns Async stream of cached status snapshots.
 */
@Remote({ mode: 'stream' }) async *observeEnvironments(signal: AbortSignal): AsyncIterable<HarnessEnvironmentSnapshot>

/**
 * Follow cached model catalogs. The stream yields the latest snapshot
 * immediately and again whenever the Host background refresh completes;
 * opening the composer therefore never launches CLI discovery.
 * @param signal - Client observation lifetime.
 * @returns Async stream of cached model catalog snapshots.
 */
@Remote({ mode: 'stream' }) async *observeModels(signal: AbortSignal): AsyncIterable<HarnessModelCatalogSnapshot>

/**
 * Save per-harness configuration overrides, apply them live to the mounted driver
 * (or native DeepSeek credentials for Standard), clear cached models, and immediately re-probe.
 * @param update - user configuration changes from Settings or Onboarding.
 * @returns refreshed environment status for the updated harness.
 */
@Remote async saveConfig(update: HarnessConfigUpdate): Promise<HarnessEnvironmentStatus>

/**
 * Reset all user overrides for one harness back to auto-detection and re-probe.
 * @param harness - target harness factory identifier.
 * @returns refreshed environment status after reset.
 */
@Remote async resetConfig(harness: string): Promise<HarnessEnvironmentStatus>

/**
 * Read whether the multi-agent first-run setup wizard has been completed.
 * @returns onboarding completion status.
 */
@Remote getOnboardingState(): Promise<HarnessOnboardingState>

/**
 * Mark the multi-agent first-run setup wizard as completed so it does not reopen automatically.
 * @returns updated onboarding state.
 */
@Remote async completeOnboarding(): Promise<HarnessOnboardingState>

/**
 * Query which harness owns a given Session (live or persisted).
 * @param sessionId - target Session identity.
 * @returns harness descriptor owning the Session (`standard` when not externally bound).
 */
@Remote sessionHarness(sessionId: SessionId): Promise<HarnessSessionInfo>

/**
 * Return all persisted and cached SessionId-to-harness bindings for sidebar badges.
 * @returns Map from DSH SessionId to external harness factory id.
 */
@Remote listSessionHarnesses(): Promise<Readonly<Record<string, string>>>

/**
 * Discover models offered by one external harness driver (never touches `ctx.llm`).
 * @param harness - external driver id (`claude-code`, `codex`, `antigravity`).
 * @returns driver-owned model list and default selection.
 */
@Remote async listModels(harness: string): Promise<HarnessModelCatalogResult>

/**
 * Refresh one external harness model catalog immediately, independent of the
 * background heartbeat. The result is published to observing Clients.
 * @param harness - external driver id (`claude-code`, `codex`, `antigravity`).
 * @returns refreshed driver-owned model list; the previous good catalog is kept on failure.
 */
@Remote async refreshModels(harness: string): Promise<HarnessModelCatalogResult>

/**
 * Record a model selection on an external-harness Session (without going through `ctx.llm`).
 * @param request - Session identity and driver-local model id.
 * @returns recorded model selection.
 */
@Remote async selectModel(request: HarnessSelectModelRequest): Promise<HarnessSelectModelResult>

/**
 * Create a fresh external-harness Session in a workspace, optionally detaching the blank placeholder it replaces.
 * The replaced Session stays live until the Client discards it with {@link disposeBlankSession}, after carrying its draft.
 * @param request - target harness, workspace/cwd, and optional blank placeholder Session to detach.
 * @returns created live Session identity and owning harness.
 */
@Remote async switchBlankSession(request: HarnessSwitchRequest): Promise<HarnessSwitchResult>

/**
 * Detach an unused blank external-harness Session from its workspace without discarding it, so the Client can
 * carry its draft to the replacement and then discard it with {@link disposeBlankSession}.
 * @param sessionId - blank external-harness Session identity.
 * @param workspaceId - optional workspace to detach from.
 */
@Remote async detachBlankSession(sessionId: SessionId, workspaceId?: WorkspaceId): Promise<void>

/**
 * Discard an unused blank external-harness Session after its draft was carried to the replacement Session.
 * Sessions that have already started a turn stay unchanged.
 * @param sessionId - blank placeholder Session identity.
 */
@Remote async disposeBlankSession(sessionId: SessionId): Promise<void>

/** Discover local conversations for the host owner.
 * @returns titles and available workspace destinations.
 */
@Remote async nativeHistory(): Promise<NativeLibrary>

/** Fork a native conversation into an independent Mesh session.
 * @param key - source selected from the local catalog.
 * @param workspaceId - destination chosen by the owner.
 * @returns the Mesh session to open.
 */
@Remote async followNative(key: string, workspaceId: WorkspaceId): Promise<SessionId>
```

Types: [HarnessConfigUpdate](harness.zh.md#configuration) · [HarnessDescriptor](harness.zh.md#drivers) · [HarnessDriver](harness.zh.md#drivers) · [HarnessEnvironmentSnapshot](harness.zh.md#configuration) · [HarnessEnvironmentStatus](harness.zh.md#configuration) · [HarnessModelCatalogResult](harness.zh.md#models) · [HarnessModelCatalogSnapshot](harness.zh.md#models) · [HarnessOnboardingState](harness.zh.md#configuration) · [HarnessSelectModelRequest](harness.zh.md#models) · [HarnessSelectModelResult](harness.zh.md#models) · [HarnessSessionInfo](harness.zh.md#drivers) · [HarnessSwitchRequest](harness.zh.md#drivers) · [HarnessSwitchResult](harness.zh.md#drivers) · [NativeLibrary](harness.zh.md#history) · [SessionId](core.zh.md) · [SessionLaunchContextProvider](harness.zh.md#drivers) · [WorkspaceId](workspace.zh.md)

Source: [`packages/harness/runtime/src/index.ts`](../../packages/harness/runtime/src/index.ts)
<!-- END GENERATED cordis-surface -->
