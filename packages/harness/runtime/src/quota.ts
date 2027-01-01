/**
 * Read-only subscription quota probes for external agent harnesses
 * (Claude Code, Codex, and Antigravity).
 *
 * Reads local OAuth credentials or invokes the provider's read-only usage CLI
 * on the Host and normalizes responses into {@link HarnessQuotaStatus}.
 * Never exposes raw credentials or tokens in returned snapshots.
 *
 * @module @deepseek-ai/dsh-harness-runtime/quota
 */

import type { HarnessDriverConfig } from '@deepseek-ai/dsh-harness-interface'
import { execFile as nodeExecFile } from 'node:child_process'
import { readFile as nodeReadFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type {
  HarnessQuotaCredits,
  HarnessQuotaStatus,
  HarnessQuotaWindow,
} from './types.ts'

const execFileAsync = promisify(nodeExecFile)

const DEFAULT_TIMEOUT_MS = 12_000
const DEFAULT_CLI_TIMEOUT_MS = 45_000
const KEYCHAIN_TIMEOUT_MS = 4_000

const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'

/** One registered external harness target for quota collection. */
export interface QuotaHarnessTarget {
  /** Stable harness identifier (`claude-code`, `codex`, `antigravity`). */
  readonly id: string
  /** Display name of the harness. */
  readonly name: string
  /** Optional saved driver configuration overrides. */
  readonly config?: HarnessDriverConfig
}

/** Injectable I/O and environment hooks for deterministic quota probing and testing. */
export interface QuotaProbeDeps {
  readonly fetch?: typeof globalThis.fetch
  readonly execFile?: (
    file: string,
    args: readonly string[],
    options: { readonly timeout: number; readonly env?: NodeJS.ProcessEnv; readonly signal?: AbortSignal | undefined },
  ) => Promise<{ readonly stdout: string; readonly stderr: string }>
  readonly readFile?: (path: string) => Promise<string>
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly now?: () => number
  readonly timeoutMs?: number
  readonly cliTimeoutMs?: number
}

const agyBucketSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  window: z.string().optional(),
  remaining_fraction: z.number(),
  reset_time: z.string().optional(),
})

const agyUsageSchema = z.object({
  status: z.string().optional(),
  error: z.string().optional(),
  response: z.string().optional(),
  command: z.object({
    data: z.object({
      groups: z.array(z.object({
        name: z.string(),
        description: z.string().optional(),
        buckets: z.array(agyBucketSchema),
      })),
    }).optional(),
  }).optional(),
})

const claudeWindowSchema = z.object({
  utilization: z.number(),
  resets_at: z.string().nullable().optional(),
}).nullable().optional()

const claudeUsageSchema = z.object({
  five_hour: claudeWindowSchema,
  seven_day: claudeWindowSchema,
  seven_day_sonnet: claudeWindowSchema,
  seven_day_opus: claudeWindowSchema,
  extra_usage: z.object({
    is_enabled: z.boolean().optional(),
    monthly_limit: z.number().nullable().optional(),
    used_credits: z.number().nullable().optional(),
    utilization: z.number().nullable().optional(),
  }).nullable().optional(),
})

const claudeCredentialsSchema = z.object({
  claudeAiOauth: z.object({
    accessToken: z.string().min(1),
    subscriptionType: z.string().optional(),
  }).optional(),
  accessToken: z.string().min(1).optional(),
})

const codexWindowSchema = z.object({
  used_percent: z.number(),
  limit_window_seconds: z.number().optional(),
  reset_after_seconds: z.number().optional(),
  reset_at: z.number().nullable().optional(),
}).nullable().optional()

const codexUsageSchema = z.object({
  plan_type: z.string().nullable().optional(),
  rate_limit: z.object({
    allowed: z.boolean().optional(),
    limit_reached: z.boolean().optional(),
    primary_window: codexWindowSchema,
    secondary_window: codexWindowSchema,
  }).nullable().optional(),
  code_review_rate_limit: z.object({
    primary_window: codexWindowSchema,
  }).nullable().optional(),
  credits: z.object({
    has_credits: z.boolean().optional(),
    unlimited: z.boolean().optional(),
    balance: z.union([z.string(), z.number()]).nullable().optional(),
  }).nullable().optional(),
})

const codexAuthSchema = z.object({
  tokens: z.object({
    access_token: z.string().min(1),
    account_id: z.string().optional(),
  }).optional(),
  access_token: z.string().min(1).optional(),
  account_id: z.string().optional(),
})

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10))
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: { readonly timeout: number; readonly env?: NodeJS.ProcessEnv; readonly signal?: AbortSignal | undefined },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return execFileAsync(file, [...args], {
    timeout: options.timeout,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    maxBuffer: 2 * 1024 * 1024,
  })
}

function defaultReadFile(path: string): Promise<string> {
  return nodeReadFile(path, 'utf8')
}

function mergeEnv(
  base: Readonly<Record<string, string | undefined>>,
  extra?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  if (extra === undefined) return { ...base }
  return { ...base, ...extra }
}

function inferCodexWindowMeta(seconds: number | undefined, fallbackId: string): { label: string; window?: string } {
  if (seconds !== undefined && Number.isFinite(seconds) && seconds > 0) {
    if (seconds <= 6 * 3600) {
      const hours = Math.round(seconds / 3600)
      return { label: `${hours}-hour limit`, window: `${hours}h` }
    }
    if (seconds >= 5 * 86400 && seconds <= 8 * 86400) {
      return { label: 'Weekly limit', window: 'weekly' }
    }
    if (seconds >= 25 * 86400) {
      return { label: 'Monthly limit', window: 'monthly' }
    }
  }
  return fallbackId === 'primary'
    ? { label: '5-hour limit', window: '5h' }
    : { label: 'Weekly limit', window: 'weekly' }
}

function unixSecondsToIso(seconds: number | null | undefined): string | undefined {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return undefined
  return new Date(seconds * 1000).toISOString()
}

function buildTimeoutSignal(timeoutMs: number, parent?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new Error('Quota probe timed out'))
  }, timeoutMs)
  const onParentAbort = () => {
    controller.abort(parent?.reason)
  }
  if (parent !== undefined) {
    if (parent.aborted) onParentAbort()
    else parent.addEventListener('abort', onParentAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      parent?.removeEventListener('abort', onParentAbort)
    },
  }
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch (_invalidJson: unknown) {
    // Non-JSON payload handled as parse failure by callers.
    return undefined
  }
}

function parseJsonPayload(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const direct = parseJsonSafe(trimmed)
  if (direct !== undefined) return direct
  const lines = trimmed.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim() ?? ''
    if (!line.startsWith('{')) continue
    const parsed = parseJsonSafe(line)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

interface ExecErrorFields {
  readonly code?: string | number | null
  readonly killed?: boolean
  readonly signal?: string | null
  readonly stdout?: string
  readonly stderr?: string
}

function readExecErrorFields(err: unknown): ExecErrorFields {
  if (typeof err !== 'object' || err === null) return {}
  const record = err as Record<string, unknown>
  const code = typeof record['code'] === 'string' || typeof record['code'] === 'number' || record['code'] === null
    ? record['code']
    : undefined
  const killed = typeof record['killed'] === 'boolean' ? record['killed'] : undefined
  const signal = typeof record['signal'] === 'string' || record['signal'] === null ? record['signal'] : undefined
  const stdout = typeof record['stdout'] === 'string' ? record['stdout'] : undefined
  const stderr = typeof record['stderr'] === 'string' ? record['stderr'] : undefined
  return {
    ...(code === undefined ? {} : { code }),
    ...(killed === undefined ? {} : { killed }),
    ...(signal === undefined ? {} : { signal }),
    ...(stdout === undefined ? {} : { stdout }),
    ...(stderr === undefined ? {} : { stderr }),
  }
}

function extractAgyPayloadError(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const parsed = agyUsageSchema.safeParse(parseJsonPayload(raw))
  if (!parsed.success) return undefined
  const detail = parsed.data.error?.trim() || parsed.data.response?.trim()
  return detail === undefined || detail === '' ? undefined : detail
}

function summarizeCliError(err: unknown, fields: ExecErrorFields): string {
  const payloadErr = extractAgyPayloadError(fields.stdout)
  if (payloadErr !== undefined) return payloadErr
  const stderrLine = fields.stderr
    ?.split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line !== '')
  if (stderrLine !== undefined) return stderrLine
  const raw = formatErrorMessage(err).trim()
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
  if (lines.length > 1 && lines[0]?.startsWith('Command failed:')) {
    return lines[1] ?? raw
  }
  return raw
}

function formatCentsOrCredits(value: number | null | undefined): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return `$${(value / 100).toFixed(2)}`
}

/**
 * Probe Antigravity quota by invoking `agy usage --json`.
 *
 * @param target - Antigravity harness target and saved configuration.
 * @param deps - Optional I/O and environment overrides.
 * @param signal - Optional cancellation signal.
 * @returns Normalized quota status for Antigravity.
 */
export async function probeAntigravityQuota(
  target: QuotaHarnessTarget,
  deps: QuotaProbeDeps = {},
  signal?: AbortSignal,
): Promise<HarnessQuotaStatus> {
  const now = (deps.now ?? Date.now)()
  const exec = deps.execFile ?? defaultExecFile
  const env = mergeEnv(deps.env ?? process.env, target.config?.extraEnv)
  const executable = target.config?.executablePath?.trim() || 'agy'
  const timeoutMs = deps.cliTimeoutMs ?? deps.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS

  let stdout: string
  try {
    const result = await exec(executable, ['usage', '--json'], { timeout: timeoutMs, env, signal })
    stdout = result.stdout
  } catch (err: unknown) {
    const fields = readExecErrorFields(err)
    if (fields.code === 'ENOENT') {
      return {
        harness: target.id,
        name: target.name,
        status: 'unavailable',
        windows: [],
        message: 'Antigravity CLI (agy) not found',
        fetchedAt: now,
      }
    }
    const timedOut = fields.code === 'ETIMEDOUT' || (fields.killed === true && signal?.aborted !== true)
    if (timedOut) {
      const timeoutSeconds = Math.max(1, Math.round(timeoutMs / 1000))
      return {
        harness: target.id,
        name: target.name,
        status: 'error',
        windows: [],
        message: `Antigravity quota check timed out after ${timeoutSeconds}s`,
        fetchedAt: now,
      }
    }
    const detail = summarizeCliError(err, fields)
    const combined = [detail, fields.stderr ?? '', fields.stdout ?? ''].join('\n')
    if (/login|auth|unauthenticated|sign in/i.test(combined)) {
      return {
        harness: target.id,
        name: target.name,
        status: 'unavailable',
        windows: [],
        message: 'Sign in with agy login to view quota',
        fetchedAt: now,
      }
    }
    if (/429|rate.?limit|too many requests/i.test(combined)) {
      return {
        harness: target.id,
        name: target.name,
        status: 'rate-limited',
        windows: [],
        message: 'Usage API temporarily rate-limited',
        fetchedAt: now,
      }
    }
    return {
      harness: target.id,
      name: target.name,
      status: 'error',
      windows: [],
      message: detail,
      fetchedAt: now,
    }
  }

  const parsed = agyUsageSchema.safeParse(parseJsonPayload(stdout))
  if (!parsed.success || parsed.data.command?.data === undefined) {
    const payloadErr = parsed.success
      ? (parsed.data.error?.trim() || parsed.data.response?.trim())
      : undefined
    if (payloadErr !== undefined && /login|auth|unauthenticated|sign in/i.test(payloadErr)) {
      return {
        harness: target.id,
        name: target.name,
        status: 'unavailable',
        windows: [],
        message: 'Sign in with agy login to view quota',
        fetchedAt: now,
      }
    }
    return {
      harness: target.id,
      name: target.name,
      status: 'error',
      windows: [],
      message: payloadErr !== undefined && payloadErr !== ''
        ? payloadErr
        : 'Unexpected response from agy usage',
      fetchedAt: now,
    }
  }

  const windows: HarnessQuotaWindow[] = []
  for (const group of parsed.data.command.data.groups) {
    for (const bucket of group.buckets) {
      const remainingPercent = clampPercent(bucket.remaining_fraction * 100)
      const usedPercent = clampPercent(100 - remainingPercent)
      const resetAt = bucket.reset_time !== undefined && bucket.reset_time.trim() !== ''
        ? bucket.reset_time
        : undefined
      windows.push({
        id: bucket.id,
        label: bucket.name,
        group: group.name,
        ...(bucket.window === undefined ? {} : { window: bucket.window }),
        remainingPercent,
        usedPercent,
        ...(resetAt === undefined ? {} : { resetAt }),
        ...(bucket.description === undefined ? {} : { detail: bucket.description }),
      })
    }
  }

  return {
    harness: target.id,
    name: target.name,
    status: 'ok',
    windows,
    fetchedAt: now,
  }
}

async function resolveClaudeOAuthToken(
  target: QuotaHarnessTarget,
  deps: QuotaProbeDeps,
  signal?: AbortSignal,
): Promise<{ readonly token: string; readonly plan?: string } | undefined> {
  const env = mergeEnv(deps.env ?? process.env, target.config?.extraEnv)
  const rawEnvToken = env['CLAUDE_CODE_OAUTH_TOKEN']?.trim()
  if (rawEnvToken !== undefined && rawEnvToken !== '') {
    if (rawEnvToken.startsWith('{')) {
      const parsed = claudeCredentialsSchema.safeParse(parseJsonSafe(rawEnvToken))
      if (parsed.success) {
        const token = parsed.data.claudeAiOauth?.accessToken ?? parsed.data.accessToken
        if (token !== undefined) {
          return {
            token,
            ...(parsed.data.claudeAiOauth?.subscriptionType === undefined
              ? {}
              : { plan: parsed.data.claudeAiOauth.subscriptionType }),
          }
        }
      }
    } else {
      return { token: rawEnvToken }
    }
  }

  const read = deps.readFile ?? defaultReadFile
  const home = deps.homeDir ?? homedir()
  const configDir = env['CLAUDE_CONFIG_DIR']?.trim() || join(home, '.claude')
  let credRaw: string | undefined
  try {
    credRaw = await read(join(configDir, '.credentials.json'))
  } catch (_noCredFile: unknown) {
    // Fallback to OS keychain on macOS when credentials file is absent.
  }
  if (credRaw !== undefined) {
    const parsed = claudeCredentialsSchema.safeParse(parseJsonSafe(credRaw))
    if (parsed.success) {
      const token = parsed.data.claudeAiOauth?.accessToken ?? parsed.data.accessToken
      if (token !== undefined) {
        return {
          token,
          ...(parsed.data.claudeAiOauth?.subscriptionType === undefined
            ? {}
            : { plan: parsed.data.claudeAiOauth.subscriptionType }),
        }
      }
    }
  }

  const platform = deps.platform ?? process.platform
  if (platform === 'darwin') {
    const exec = deps.execFile ?? defaultExecFile
    let keychainStdout: string | undefined
    try {
      keychainStdout = (await exec(
        'security',
        ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
        { timeout: KEYCHAIN_TIMEOUT_MS, env, signal },
      )).stdout
    } catch (_noKeychain: unknown) {
      // Keychain item missing or inaccessible; report unavailable below.
    }
    if (keychainStdout !== undefined) {
      const parsed = claudeCredentialsSchema.safeParse(parseJsonSafe(keychainStdout.trim()))
      if (parsed.success) {
        const token = parsed.data.claudeAiOauth?.accessToken ?? parsed.data.accessToken
        if (token !== undefined) {
          return {
            token,
            ...(parsed.data.claudeAiOauth?.subscriptionType === undefined
              ? {}
              : { plan: parsed.data.claudeAiOauth.subscriptionType }),
          }
        }
      }
    }
  }

  return undefined
}

/**
 * Probe Claude Code subscription quota via Anthropic's OAuth usage endpoint.
 *
 * @param target - Claude Code harness target and saved configuration.
 * @param deps - Optional I/O and environment overrides.
 * @param signal - Optional cancellation signal.
 * @returns Normalized quota status for Claude Code.
 */
export async function probeClaudeCodeQuota(
  target: QuotaHarnessTarget,
  deps: QuotaProbeDeps = {},
  signal?: AbortSignal,
): Promise<HarnessQuotaStatus> {
  const now = (deps.now ?? Date.now)()
  const cred = await resolveClaudeOAuthToken(target, deps, signal)
  if (cred === undefined) {
    return {
      harness: target.id,
      name: target.name,
      status: 'unavailable',
      windows: [],
      message: 'Sign in with claude auth login to view subscription quota',
      fetchedAt: now,
    }
  }

  const fetchImpl = deps.fetch ?? globalThis.fetch
  const timeout = buildTimeoutSignal(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal)
  try {
    const res = await fetchImpl(CLAUDE_USAGE_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${cred.token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        Accept: 'application/json',
        'User-Agent': 'claude-code/1.0',
      },
      signal: timeout.signal,
    })

    if (res.status === 401 || res.status === 403) {
      return {
        harness: target.id,
        name: target.name,
        status: 'unavailable',
        ...(cred.plan === undefined ? {} : { plan: cred.plan }),
        windows: [],
        message: 'Session expired — run claude auth login',
        fetchedAt: now,
      }
    }

    if (res.status === 429) {
      return {
        harness: target.id,
        name: target.name,
        status: 'rate-limited',
        ...(cred.plan === undefined ? {} : { plan: cred.plan }),
        windows: [],
        message: 'Usage API temporarily rate-limited',
        fetchedAt: now,
      }
    }

    if (!res.ok) {
      return {
        harness: target.id,
        name: target.name,
        status: 'error',
        ...(cred.plan === undefined ? {} : { plan: cred.plan }),
        windows: [],
        message: `Usage API returned HTTP ${res.status}`,
        fetchedAt: now,
      }
    }

    const body: unknown = await res.json()
    const parsed = claudeUsageSchema.safeParse(body)
    if (!parsed.success) {
      return {
        harness: target.id,
        name: target.name,
        status: 'error',
        ...(cred.plan === undefined ? {} : { plan: cred.plan }),
        windows: [],
        message: 'Unexpected response from Claude usage API',
        fetchedAt: now,
      }
    }

    const windows: HarnessQuotaWindow[] = []
    const pushWindow = (
      id: string,
      label: string,
      windowTag: string,
      raw: { readonly utilization: number; readonly resets_at?: string | null | undefined } | null | undefined,
    ): void => {
      if (raw === null || raw === undefined) return
      const usedPercent = clampPercent(raw.utilization)
      const remainingPercent = clampPercent(100 - usedPercent)
      const resetAt = typeof raw.resets_at === 'string' && raw.resets_at.trim() !== ''
        ? raw.resets_at
        : undefined
      windows.push({
        id,
        label,
        window: windowTag,
        remainingPercent,
        usedPercent,
        ...(resetAt === undefined ? {} : { resetAt }),
      })
    }

    pushWindow('five_hour', '5-hour limit', '5h', parsed.data.five_hour)
    pushWindow('seven_day', 'Weekly limit', 'weekly', parsed.data.seven_day)
    pushWindow('seven_day_sonnet', 'Weekly (Sonnet)', 'weekly', parsed.data.seven_day_sonnet)
    pushWindow('seven_day_opus', 'Weekly (Opus)', 'weekly', parsed.data.seven_day_opus)

    let credits: HarnessQuotaCredits | undefined
    const extra = parsed.data.extra_usage
    if (extra !== null && extra !== undefined && extra.is_enabled === true) {
      const used = formatCentsOrCredits(extra.used_credits)
      const limit = formatCentsOrCredits(extra.monthly_limit)
      credits = {
        enabled: true,
        ...(used === undefined ? {} : { used }),
        ...(limit === undefined ? {} : { limit }),
      }
    }

    return {
      harness: target.id,
      name: target.name,
      status: 'ok',
      ...(cred.plan === undefined ? {} : { plan: cred.plan }),
      windows,
      ...(credits === undefined ? {} : { credits }),
      fetchedAt: now,
    }
  } catch (err: unknown) {
    return {
      harness: target.id,
      name: target.name,
      status: 'error',
      ...(cred.plan === undefined ? {} : { plan: cred.plan }),
      windows: [],
      message: formatErrorMessage(err),
      fetchedAt: now,
    }
  } finally {
    timeout.cleanup()
  }
}

async function resolveCodexOAuthToken(
  target: QuotaHarnessTarget,
  deps: QuotaProbeDeps,
): Promise<{ readonly token: string; readonly accountId?: string } | undefined> {
  const env = mergeEnv(deps.env ?? process.env, target.config?.extraEnv)
  const read = deps.readFile ?? defaultReadFile
  const home = deps.homeDir ?? homedir()
  const codexHome = env['CODEX_HOME']?.trim() || join(home, '.codex')
  try {
    const raw = await read(join(codexHome, 'auth.json'))
    const parsed = codexAuthSchema.safeParse(parseJsonSafe(raw))
    if (!parsed.success) return undefined
    const token = parsed.data.tokens?.access_token ?? parsed.data.access_token
    if (token === undefined) return undefined
    const accountId = parsed.data.tokens?.account_id ?? parsed.data.account_id
    return {
      token,
      ...(accountId === undefined || accountId.trim() === '' ? {} : { accountId }),
    }
  } catch (_noAuthFile: unknown) {
    // Missing or unreadable auth.json means Codex OAuth login is not configured.
    return undefined
  }
}

/**
 * Probe Codex subscription quota via ChatGPT's usage endpoint using `~/.codex/auth.json`.
 *
 * @param target - Codex harness target and saved configuration.
 * @param deps - Optional I/O and environment overrides.
 * @param signal - Optional cancellation signal.
 * @returns Normalized quota status for Codex.
 */
export async function probeCodexQuota(
  target: QuotaHarnessTarget,
  deps: QuotaProbeDeps = {},
  signal?: AbortSignal,
): Promise<HarnessQuotaStatus> {
  const now = (deps.now ?? Date.now)()
  const cred = await resolveCodexOAuthToken(target, deps)
  if (cred === undefined) {
    return {
      harness: target.id,
      name: target.name,
      status: 'unavailable',
      windows: [],
      message: 'Sign in with codex login to view subscription quota',
      fetchedAt: now,
    }
  }

  const fetchImpl = deps.fetch ?? globalThis.fetch
  const timeout = buildTimeoutSignal(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal)
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${cred.token}`,
      Accept: 'application/json',
      'User-Agent': 'codex-cli',
    }
    if (cred.accountId !== undefined) {
      headers['ChatGPT-Account-Id'] = cred.accountId
    }

    const res = await fetchImpl(CODEX_USAGE_URL, {
      method: 'GET',
      headers,
      signal: timeout.signal,
    })

    if (res.status === 401 || res.status === 403) {
      return {
        harness: target.id,
        name: target.name,
        status: 'unavailable',
        windows: [],
        message: 'Session expired — run codex login',
        fetchedAt: now,
      }
    }

    if (res.status === 429) {
      return {
        harness: target.id,
        name: target.name,
        status: 'rate-limited',
        windows: [],
        message: 'Usage API temporarily rate-limited',
        fetchedAt: now,
      }
    }

    if (!res.ok) {
      return {
        harness: target.id,
        name: target.name,
        status: 'error',
        windows: [],
        message: `Usage API returned HTTP ${res.status}`,
        fetchedAt: now,
      }
    }

    const body: unknown = await res.json()
    const parsed = codexUsageSchema.safeParse(body)
    if (!parsed.success) {
      return {
        harness: target.id,
        name: target.name,
        status: 'error',
        windows: [],
        message: 'Unexpected response from Codex usage API',
        fetchedAt: now,
      }
    }

    const windows: HarnessQuotaWindow[] = []
    const pushCodexWindow = (
      id: string,
      raw: {
        readonly used_percent: number
        readonly limit_window_seconds?: number | undefined
        readonly reset_at?: number | null | undefined
      } | null | undefined,
      overrideLabel?: string,
    ): void => {
      if (raw === null || raw === undefined) return
      const meta = inferCodexWindowMeta(raw.limit_window_seconds, id)
      const usedPercent = clampPercent(raw.used_percent)
      const remainingPercent = clampPercent(100 - usedPercent)
      const resetAt = unixSecondsToIso(raw.reset_at)
      windows.push({
        id,
        label: overrideLabel ?? meta.label,
        ...(meta.window === undefined ? {} : { window: meta.window }),
        remainingPercent,
        usedPercent,
        ...(resetAt === undefined ? {} : { resetAt }),
      })
    }

    pushCodexWindow('primary', parsed.data.rate_limit?.primary_window)
    pushCodexWindow('secondary', parsed.data.rate_limit?.secondary_window)
    pushCodexWindow('code_review', parsed.data.code_review_rate_limit?.primary_window, 'Code review')

    const plan = typeof parsed.data.plan_type === 'string' && parsed.data.plan_type.trim() !== ''
      ? parsed.data.plan_type
      : undefined

    let credits: HarnessQuotaCredits | undefined
    const rawCredits = parsed.data.credits
    if (rawCredits !== null && rawCredits !== undefined && (rawCredits.has_credits === true || rawCredits.unlimited === true)) {
      const balance = rawCredits.balance !== null && rawCredits.balance !== undefined
        ? String(rawCredits.balance)
        : undefined
      credits = {
        enabled: true,
        ...(rawCredits.unlimited === true ? { unlimited: true } : {}),
        ...(balance === undefined ? {} : { balance }),
      }
    }

    return {
      harness: target.id,
      name: target.name,
      status: 'ok',
      ...(plan === undefined ? {} : { plan }),
      windows,
      ...(credits === undefined ? {} : { credits }),
      fetchedAt: now,
    }
  } catch (err: unknown) {
    return {
      harness: target.id,
      name: target.name,
      status: 'error',
      windows: [],
      message: formatErrorMessage(err),
      fetchedAt: now,
    }
  } finally {
    timeout.cleanup()
  }
}

/**
 * Probe quota for a single external harness target, preserving previously cached
 * windows when the probe hits HTTP 429 (`rate-limited`) or a transient error.
 *
 * @param target - External harness target metadata and saved config.
 * @param previous - Optional previous status for preserving windows on transient failures.
 * @param deps - Optional I/O and environment overrides.
 * @param signal - Optional cancellation signal.
 * @returns Normalized quota status for the target harness.
 */
export async function probeHarnessQuota(
  target: QuotaHarnessTarget,
  previous?: HarnessQuotaStatus,
  deps: QuotaProbeDeps = {},
  signal?: AbortSignal,
): Promise<HarnessQuotaStatus> {
  let result: HarnessQuotaStatus
  switch (target.id) {
    case 'antigravity':
      result = await probeAntigravityQuota(target, deps, signal)
      break
    case 'claude-code':
      result = await probeClaudeCodeQuota(target, deps, signal)
      break
    case 'codex':
      result = await probeCodexQuota(target, deps, signal)
      break
    default:
      result = {
        harness: target.id,
        name: target.name,
        status: 'unavailable',
        windows: [],
        message: 'Quota reporting is not supported for this harness',
        fetchedAt: (deps.now ?? Date.now)(),
      }
      break
  }

  if (
    (result.status === 'rate-limited' || result.status === 'error')
    && previous !== undefined
    && previous.windows.length > 0
  ) {
    return {
      ...result,
      ...(previous.plan === undefined ? {} : { plan: previous.plan }),
      windows: previous.windows,
      ...(previous.credits === undefined ? {} : { credits: previous.credits }),
    }
  }
  return result
}

/**
 * Probe quotas concurrently for all registered external harnesses.
 *
 * @param targets - Ordered external harness targets.
 * @param previous - Optional map of previously cached statuses by harness id.
 * @param deps - Optional I/O and environment overrides.
 * @param signal - Optional cancellation signal.
 * @returns Ordered quota statuses matching `targets`.
 */
export async function collectHarnessQuotas(
  targets: readonly QuotaHarnessTarget[],
  previous?: ReadonlyMap<string, HarnessQuotaStatus>,
  deps: QuotaProbeDeps = {},
  signal?: AbortSignal,
): Promise<readonly HarnessQuotaStatus[]> {
  return Promise.all(
    targets.map(target => probeHarnessQuota(target, previous?.get(target.id), deps, signal)),
  )
}
