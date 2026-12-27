/**
 * Shared Host/Client wire types for the independent multi-harness plugin runtime.
 *
 * @module @deepseek-ai/dsh-harness-runtime/types
 */

import type { HarnessMcpServerConfig } from '@deepseek-ai/dsh-harness-interface'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

/** One registered agent harness exposed to the UI. */
export interface HarnessDescriptor {
  /** Stable factory identifier (`standard`, `claude-code`, `codex`, `antigravity`). */
  readonly id: string
  /** Display name rendered in selectors and session headers. */
  readonly name: string
  /** Whether DSH agent presets apply to sessions created by this harness. */
  readonly supportsPresets: boolean
}

/** One selectable model exposed by an external harness driver. */
export interface HarnessModelOption {
  /** Driver-local model identifier. */
  readonly id: string
  /** Human-readable model name. */
  readonly name: string
  /** Optional model description shown in the menu. */
  readonly description?: string
  /** Whether this model is the driver's default. */
  readonly default?: boolean
  /** Optional advertised context window in tokens. */
  readonly contextWindow?: number
  /** Reasoning choices advertised by the adapter. */
  readonly reasoning?: {
    readonly efforts: readonly { readonly id: string; readonly name: string; readonly description?: string }[]
    readonly defaultEffort?: string
  }
}

/** Model catalog returned by an external harness driver. */
export interface HarnessModelCatalogResult {
  /** Factory identifier owning these models. */
  readonly harness: string
  /** Selectable models advertised by the driver. */
  readonly models: readonly HarnessModelOption[]
  /** Driver default model id when advertised. */
  readonly defaultModel?: string
  /** Non-fatal discovery error message when listing failed. */
  readonly error?: string
}

/** Latest cached model catalogs broadcast by the Host background refresh. */
export interface HarnessModelCatalogSnapshot {
  /** Latest cached catalog per external harness factory id. */
  readonly catalogs: Readonly<Record<string, HarnessModelCatalogResult>>
  /** Completion time of the latest refresh in milliseconds since epoch; absent before the first refresh finishes. */
  readonly checkedAt?: number
}

/** Harness identity owning one Session. */
export interface HarnessSessionInfo {
  /** Target Session identity. */
  readonly sessionId: SessionId
  /** Owning factory identifier (`standard` when not owned by an external driver). */
  readonly harness: string
  /** Display name of the owning harness. */
  readonly name: string
  /** Whether DSH agent presets apply to this Session. */
  readonly supportsPresets: boolean
}

/** Request to create a fresh external-harness Session or replace a blank placeholder Session. */
export interface HarnessSwitchRequest {
  /** Target factory identifier (must be an external driver registered by this plugin). */
  readonly harness: string
  /** Optional workspace receiving the created Session. */
  readonly workspaceId?: WorkspaceId
  /** Optional blank Session to detach from the workspace after replacement; the Client discards it after carrying its draft. */
  readonly replaceSessionId?: SessionId
  /** Optional working directory when no workspace is provided. */
  readonly cwd?: string
}

/** Result of creating or replacing a blank Session with an external harness. */
export interface HarnessSwitchResult {
  /** Newly created live Session identity. */
  readonly sessionId: SessionId
  /** Owning factory identifier. */
  readonly harness: string
}

/** Request to select a model on an external-harness Session. */
export interface HarnessSelectModelRequest {
  /** Target Session identity. */
  readonly sessionId: SessionId
  /** Driver-local model identifier. */
  readonly model: string
  /** Optional reasoning effort identifier. */
  readonly reasoningEffort?: string
}

/** Confirmed model selection recorded on an external-harness Session. */
export interface HarnessSelectModelResult {
  /** Provider route recorded in the Session's model selection (`harness`). */
  readonly provider: string
  /** Selected model identifier. */
  readonly model: string
  /** Optional reasoning effort identifier. */
  readonly reasoningEffort?: string
}

/** Persisted binding linking one DSH Session to an external driver and native session id. */
export interface HarnessSessionBinding {
  /** Owning factory identifier. */
  readonly harness: string
  /** Native session/thread/conversation id owned by the external driver. */
  readonly driverSessionId?: string
  /** Native session/thread/conversation this Mesh session was forked from. */
  readonly forkedFrom?: string
  /** Legacy live-sync prefix retained for upgrade of earlier imported sessions. */
  readonly imported?: { readonly count: number; readonly digest: string }
  /** Canonical working directory captured at creation. */
  readonly cwd?: string
}

/** Wire-safe view of a user's stored configuration for one harness (never carries plaintext secrets). */
export interface HarnessConfigView {
  /** Custom CLI executable path overriding PATH / auto-discovery. */
  readonly executablePath?: string
  /** Whether an API key override is currently stored for this harness. */
  readonly hasApiKey: boolean
  /** Masked preview of the stored API key (for example `sk-••••1234`), when stored. */
  readonly apiKeyPreview?: string
  /** Custom API base URL override, when configured. */
  readonly baseUrl?: string
  /** Custom default model id override, when configured. */
  readonly defaultModel?: string
  /** Additional user-configured environment variables passed to the harness CLI. */
  readonly extraEnv?: Readonly<Record<string, string>>
}

/** Per-session environment and instruction additions supplied by Host extension plugins. */
export interface SessionLaunchContext {
  /** Additional environment variables merged into driver child processes. */
  readonly env?: Readonly<Record<string, string>>
  /** Optional stdio MCP servers injected into the harness session. */
  readonly mcpServers?: Readonly<Record<string, HarnessMcpServerConfig>>
  /** Short session-scoped system instructions appended to the driver prompt. */
  readonly instructionsAppend?: string
}

/** Callback supplying per-session launch context for external harness sessions. */
export type SessionLaunchContextProvider = (info: {
  readonly sessionId: SessionId
  readonly harness: string
  readonly cwd: string
}) => SessionLaunchContext | undefined

/** Partial configuration update submitted from Settings or the setup wizard. */
export interface HarnessConfigUpdate {
  /** Target harness identifier (`claude-code`, `codex`, `antigravity`, `standard`). */
  readonly harness: string
  /** Custom CLI executable path (empty string clears override). */
  readonly executablePath?: string
  /** New API key to store (omitted leaves existing key untouched). */
  readonly apiKey?: string
  /** When true, removes any stored API key override. */
  readonly clearApiKey?: boolean
  /** Custom API base URL (empty string clears override). */
  readonly baseUrl?: string
  /** Custom default model id (empty string clears override). */
  readonly defaultModel?: string
  /** Full replacement map of custom environment variables. */
  readonly extraEnv?: Readonly<Record<string, string>>
}

/** First-run multi-agent onboarding completion status. */
export interface HarnessOnboardingState {
  /** Whether the user has already completed or skipped the setup wizard. */
  readonly completed: boolean
}

/** Local environment & authentication diagnostics for one harness in Settings. */
export interface HarnessEnvironmentStatus {
  /** Stable factory identifier (`standard`, `claude-code`, `codex`, `antigravity`). */
  readonly id: string
  /** Display name of the harness. */
  readonly name: string
  /** Readiness state detected on the Host machine. */
  readonly status: 'ready' | 'needs-auth' | 'missing' | 'error'
  /** Resolved CLI executable path, when applicable. */
  readonly executablePath?: string
  /** Detected CLI/runtime version string, when available. */
  readonly version?: string
  /** Whether local authentication or API credentials were detected. */
  readonly authenticated?: boolean
  /** Short human-readable summary of detected environment or auth state. */
  readonly detail?: string
  /** Actionable install/login guidance when status is not `'ready'`. */
  readonly hint?: string
  /** Single copyable terminal command for installing or signing in, when applicable. */
  readonly commandHint?: string
  /** Optional raw technical stderr/error detail shown only inside a collapsed disclosure. */
  readonly rawError?: string
  /** Current saved user configuration (secrets redacted). */
  readonly config?: HarnessConfigView
}

/** Latest cached environment statuses broadcast by the Host background probe. */
export interface HarnessEnvironmentSnapshot {
  /** Environment rows in the Host's registration order. */
  readonly statuses: readonly HarnessEnvironmentStatus[]
  /** Completion time of the latest probe in milliseconds since epoch; absent before the first probe finishes. */
  readonly checkedAt?: number
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'harness/history': { readonly reason: string }
    'harness/not-found': { readonly harness: string }
    'harness/model': { readonly harness: string }
    'harness/not-external': { readonly sessionId: SessionId }
    'harness/session-started': { readonly sessionId: SessionId }
  }
}

/** A stored ACP thread. Completed exchanges are read only on import. */
export interface NativeThread {
  readonly key: string
  readonly harness: string
  readonly title: string
  readonly cwd: string
  readonly updatedAt?: number
  readonly sessionId?: SessionId
}

/** Owner-only discovery results. File paths stay on the Host. */
export interface NativeLibrary {
  readonly threads: readonly NativeThread[]
  readonly workspaces: readonly { readonly id: WorkspaceId; readonly path: string; readonly title: string }[]
  readonly skipped: number
  readonly unavailable?: readonly string[]
}

/** One rolling or fixed quota window reported by an external agent harness. */
export interface HarnessQuotaWindow {
  /** Stable bucket identifier (for example `five_hour`, `seven_day`, `gemini-weekly`). */
  readonly id: string
  /** Display label for this window (for example `5-hour limit`, `Weekly limit`). */
  readonly label: string
  /** Optional model-family group label when one agent reports multiple groups. */
  readonly group?: string
  /** Window duration tag when known (`5h`, `weekly`, `monthly`, or custom). */
  readonly window?: string
  /** Remaining quota percentage in `[0, 100]`. */
  readonly remainingPercent: number
  /** Consumed quota percentage in `[0, 100]`. */
  readonly usedPercent: number
  /** ISO 8601 UTC timestamp when this window resets, when reported. */
  readonly resetAt?: string
  /** Optional provider description for this window or group. */
  readonly detail?: string
}

/** Optional extra-usage or credit balance reported alongside quota windows. */
export interface HarnessQuotaCredits {
  /** Whether extra usage or credits are active on the account. */
  readonly enabled: boolean
  /** Whether the account has unlimited credits. */
  readonly unlimited?: boolean
  /** Formatted remaining balance string, when reported. */
  readonly balance?: string
  /** Formatted used amount string, when reported. */
  readonly used?: string
  /** Formatted monthly or total limit string, when reported. */
  readonly limit?: string
}

/** Read-only quota status for one external agent harness. */
export interface HarnessQuotaStatus {
  /** Stable harness identifier (`claude-code`, `codex`, `antigravity`). */
  readonly harness: string
  /** Human-readable harness name. */
  readonly name: string
  /** Query outcome (`ok`, `unavailable`, `rate-limited`, or `error`). */
  readonly status: 'ok' | 'unavailable' | 'rate-limited' | 'error'
  /** Subscription plan label when reported (for example `pro`, `max`, `plus`). */
  readonly plan?: string
  /** Reported quota windows, ordered by group and window. */
  readonly windows: readonly HarnessQuotaWindow[]
  /** Optional extra-usage or credit balance summary. */
  readonly credits?: HarnessQuotaCredits
  /** Short diagnostic note when unavailable, rate-limited, or errored. */
  readonly message?: string
  /** Epoch timestamp in milliseconds when this status was collected. */
  readonly fetchedAt: number
}

/** Latest cached quota snapshot across all registered external harnesses. */
export interface HarnessQuotaSnapshot {
  /** Per-harness quota statuses in registration order. */
  readonly quotas: readonly HarnessQuotaStatus[]
  /** Completion time of the latest refresh in ms since epoch; absent before the first refresh finishes. */
  readonly checkedAt?: number
}
