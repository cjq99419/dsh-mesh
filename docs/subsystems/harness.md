# Mesh sessions

English | [中文](harness.zh.md)

The [harness packages](../../packages/harness/README.md) run external sessions alongside Standard. The registered factory owns each DSH session. The external server owns its model, tools and history.

<a id="drivers"></a>
## Drivers and identity

`HarnessDriver` creates or resumes a session in the selected workspace. `HarnessSwitchRequest` replaces a blank conversation and `HarnessSwitchResult` identifies the destination. `HarnessDescriptor` identifies a registered factory. `HarnessSessionInfo` reports the owner of a specific conversation. A `SessionLaunchContextProvider` supplies environment variables, MCP launch arguments and instructions. Mesh records its appended instructions in a developer message and supplies a separate `dshm` identity for each session.

<a id="configuration"></a>
## Configuration and probes

`HarnessConfigUpdate` changes the executable path, credentials, default model or environment. `HarnessEnvironmentSnapshot` publishes the latest `HarnessEnvironmentStatus` per driver. A ready adapter can answer ACP probes. An absent `authenticated` value means the server did not confirm authentication. `HarnessOnboardingState` separately tracks completion of the setup dialog.

<a id="models"></a>
## Model and effort selection

`HarnessModelCatalogSnapshot` carries a `HarnessModelCatalogResult` per driver. A failed refresh can return the last catalog alongside the error. `HarnessSelectModelRequest` names a session, model and optional thought level. `HarnessSelectModelResult` acknowledges the recorded selection for the next prompt. The client checks the live controls again before sending that prompt.

<a id="permissions"></a>
## Permissions

Each external session maps the active DSH permission preset to the driver-native permission mode. A preset change updates a live ACP session through its `mode` control. Antigravity's full-access sandbox is a process launch flag, so switching to or from full access restarts its process; an active turn is interrupted and resumed with a `harness-permission-change` context message.

<a id="history"></a>
## Saved conversations

`NativeLibrary` lists import candidates, destination workspaces and unavailable adapters. A saved binding uses the pair of driver name and external session ID. Mesh resumes that ID or reports failure. An import needs an independent fork. A failed legacy conversion blocks new prompts to the source. An adapter without archive support leaves archiving local to Mesh.

<a id="coordination"></a>
## Task coordination

`MeshConfigUpdate` changes the active `MeshConfig`. The session identity authorizes each `MeshIpcCommand`. A `MeshDispatch` tracks a worker and task. Asking wakes the coordinator and replying wakes the worker. A successful outcome requires an explicit `done` report. A silent exit or error can trigger escalation. Handoff delivers a separate message. Subscribers receive `MeshSessionOverview` for one session and `MeshSidebarTopology` for the sidebar.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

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

Types: [MeshConfig](harness.md#coordination) · [MeshConfigUpdate](harness.md#coordination) · [MeshDispatch](harness.md#coordination) · [MeshIpcCommand](harness.md#coordination) · [MeshSessionOverview](harness.md#coordination) · [MeshSidebarTopology](harness.md#coordination) · [SessionId](core.md)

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

Types: [HarnessConfigUpdate](harness.md#configuration) · [HarnessDescriptor](harness.md#drivers) · [HarnessDriver](harness.md#drivers) · [HarnessEnvironmentSnapshot](harness.md#configuration) · [HarnessEnvironmentStatus](harness.md#configuration) · [HarnessModelCatalogResult](harness.md#models) · [HarnessModelCatalogSnapshot](harness.md#models) · [HarnessOnboardingState](harness.md#configuration) · [HarnessSelectModelRequest](harness.md#models) · [HarnessSelectModelResult](harness.md#models) · [HarnessSessionInfo](harness.md#drivers) · [HarnessSwitchRequest](harness.md#drivers) · [HarnessSwitchResult](harness.md#drivers) · [NativeLibrary](harness.md#history) · [SessionId](core.md) · [SessionLaunchContextProvider](harness.md#drivers) · [WorkspaceId](workspace.md)

Source: [`packages/harness/runtime/src/index.ts`](../../packages/harness/runtime/src/index.ts)
<!-- END GENERATED cordis-surface -->
