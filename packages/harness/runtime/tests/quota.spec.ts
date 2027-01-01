/**
 * Unit tests for Host-side read-only quota probes (Antigravity, Claude Code, Codex).
 */

import { describe, expect, it, vi } from 'vitest'
import {
  collectHarnessQuotas,
  probeAntigravityQuota,
  probeClaudeCodeQuota,
  probeCodexQuota,
  probeHarnessQuota,
  type QuotaProbeDeps,
} from '../src/quota.ts'
import type { HarnessQuotaStatus } from '../src/types.ts'

const NOW = 1_700_000_000_000

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('probeAntigravityQuota', () => {
  it('parses agy usage --json groups and buckets into normalized windows', async () => {
    const execFile = vi.fn<NonNullable<QuotaProbeDeps['execFile']>>(async () => ({
      stdout: JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  {
                    id: 'gemini-weekly',
                    name: 'Weekly Limit Remaining',
                    window: 'weekly',
                    remaining_fraction: 0.5939,
                    reset_time: '2026-12-31T16:36:19Z',
                    description: 'Refreshes in 5 days',
                  },
                  {
                    id: 'gemini-5h',
                    name: 'Five Hour Limit Remaining',
                    window: '5h',
                    remaining_fraction: 0.9425,
                    reset_time: '2026-12-26T19:35:28Z',
                  },
                ],
              },
              {
                name: 'Claude and GPT models',
                buckets: [
                  {
                    id: '3p-5h',
                    name: 'Five Hour Limit Remaining',
                    window: '5h',
                    remaining_fraction: 1,
                  },
                ],
              },
            ],
          },
        },
      }),
      stderr: '',
    }))

    const result = await probeAntigravityQuota(
      { id: 'antigravity', name: 'Antigravity', config: { executablePath: '/usr/local/bin/agy' } },
      { execFile, now: () => NOW, env: {} },
    )

    expect(execFile).toHaveBeenCalledTimes(1)
    expect(execFile.mock.calls[0]?.[0]).toBe('/usr/local/bin/agy')
    expect(execFile.mock.calls[0]?.[1]).toEqual(['usage', '--json'])
    expect(execFile.mock.calls[0]?.[2]?.timeout).toBe(45_000)
    expect(result).toEqual({
      harness: 'antigravity',
      name: 'Antigravity',
      status: 'ok',
      fetchedAt: NOW,
      windows: [
        {
          id: 'gemini-weekly',
          label: 'Weekly Limit Remaining',
          group: 'Gemini Models',
          window: 'weekly',
          remainingPercent: 59.4,
          usedPercent: 40.6,
          resetAt: '2026-12-31T16:36:19Z',
          detail: 'Refreshes in 5 days',
        },
        {
          id: 'gemini-5h',
          label: 'Five Hour Limit Remaining',
          group: 'Gemini Models',
          window: '5h',
          remainingPercent: 94.3,
          usedPercent: 5.7,
          resetAt: '2026-12-26T19:35:28Z',
        },
        {
          id: '3p-5h',
          label: 'Five Hour Limit Remaining',
          group: 'Claude and GPT models',
          window: '5h',
          remainingPercent: 100,
          usedPercent: 0,
        },
      ],
    })
  })

  it('reports unavailable when agy binary is missing', async () => {
    const err = Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' })
    const result = await probeAntigravityQuota(
      { id: 'antigravity', name: 'Antigravity' },
      { execFile: async () => { throw err }, now: () => NOW, env: {} },
    )
    expect(result.status).toBe('unavailable')
    expect(result.windows).toEqual([])
  })

  it('formats execFile timeout kills into an actionable timeout message', async () => {
    const err = Object.assign(new Error('Command failed: agy usage --json\n'), {
      code: null,
      killed: true,
      signal: 'SIGTERM',
    })
    const result = await probeAntigravityQuota(
      { id: 'antigravity', name: 'Antigravity' },
      { execFile: async () => { throw err }, cliTimeoutMs: 45_000, now: () => NOW, env: {} },
    )
    expect(result.status).toBe('error')
    expect(result.message).toBe('Antigravity quota check timed out after 45s')
  })

  it('parses JSON payload even when agy prints leading log lines on stdout', async () => {
    const payload = JSON.stringify({
      status: 'SUCCESS',
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.8 },
              ],
            },
          ],
        },
      },
    })
    const result = await probeAntigravityQuota(
      { id: 'antigravity', name: 'Antigravity' },
      {
        execFile: async () => ({ stdout: `Checking updates...\n${payload}\n`, stderr: '' }),
        now: () => NOW,
        env: {},
      },
    )
    expect(result.status).toBe('ok')
    expect(result.windows).toHaveLength(1)
    expect(result.windows[0]?.remainingPercent).toBe(80)
  })

  it('extracts auth errors from stdout JSON and preserves previous windows on transient errors', async () => {
    const authErr = Object.assign(new Error('Command failed: agy usage --json\n'), {
      code: 1,
      stdout: JSON.stringify({ status: 'ERROR', error: 'User is unauthenticated, please sign in' }),
      stderr: '',
    })
    const authResult = await probeAntigravityQuota(
      { id: 'antigravity', name: 'Antigravity' },
      { execFile: async () => { throw authErr }, now: () => NOW, env: {} },
    )
    expect(authResult.status).toBe('unavailable')
    expect(authResult.message).toBe('Sign in with agy login to view quota')

    const previous: HarnessQuotaStatus = {
      harness: 'antigravity',
      name: 'Antigravity',
      status: 'ok',
      windows: [{ id: 'gemini-5h', label: 'Five Hour Limit Remaining', window: '5h', remainingPercent: 76.1, usedPercent: 23.9 }],
      fetchedAt: NOW - 60_000,
    }
    const timeoutErr = Object.assign(new Error('Command failed: agy usage --json\n'), {
      code: null,
      killed: true,
      signal: 'SIGTERM',
    })
    const preserved = await probeHarnessQuota(
      { id: 'antigravity', name: 'Antigravity' },
      previous,
      { execFile: async () => { throw timeoutErr }, cliTimeoutMs: 45_000, now: () => NOW, env: {} },
    )
    expect(preserved.status).toBe('error')
    expect(preserved.message).toBe('Antigravity quota check timed out after 45s')
    expect(preserved.windows).toEqual(previous.windows)

    const cleared = await probeHarnessQuota(
      { id: 'antigravity', name: 'Antigravity' },
      previous,
      { execFile: async () => { throw authErr }, now: () => NOW, env: {} },
    )
    expect(cleared.status).toBe('unavailable')
    expect(cleared.windows).toEqual([])
  })
})

describe('probeClaudeCodeQuota', () => {
  it('fetches OAuth usage from ~/.claude/.credentials.json and parses windows and extra usage', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () => jsonResponse({
      five_hour: { utilization: 37, resets_at: '2026-06-06T04:59:59Z' },
      seven_day: { utilization: 26.5, resets_at: '2026-06-10T14:59:59Z' },
      seven_day_sonnet: { utilization: 1, resets_at: '2026-06-11T20:59:59Z' },
      seven_day_opus: null,
      extra_usage: { is_enabled: true, used_credits: 450, monthly_limit: 5000 },
    }))
    const readFile = vi.fn(async () => JSON.stringify({
      claudeAiOauth: { accessToken: 'sk-ant-oat-test', subscriptionType: 'max' },
    }))

    const result = await probeClaudeCodeQuota(
      { id: 'claude-code', name: 'Claude Code' },
      { fetch: fetchMock, readFile, env: {}, homeDir: '/home/tester', platform: 'linux', now: () => NOW },
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const call = fetchMock.mock.calls[0]
    expect(call?.[0]).toBe('https://api.anthropic.com/api/oauth/usage')
    expect(call?.[1]?.headers).toMatchObject({
      Authorization: 'Bearer sk-ant-oat-test',
      'anthropic-beta': 'oauth-2025-04-20',
    })
    expect(result).toEqual({
      harness: 'claude-code',
      name: 'Claude Code',
      status: 'ok',
      plan: 'max',
      fetchedAt: NOW,
      windows: [
        { id: 'five_hour', label: '5-hour limit', window: '5h', remainingPercent: 63, usedPercent: 37, resetAt: '2026-06-06T04:59:59Z' },
        { id: 'seven_day', label: 'Weekly limit', window: 'weekly', remainingPercent: 73.5, usedPercent: 26.5, resetAt: '2026-06-10T14:59:59Z' },
        { id: 'seven_day_sonnet', label: 'Weekly (Sonnet)', window: 'weekly', remainingPercent: 99, usedPercent: 1, resetAt: '2026-06-11T20:59:59Z' },
      ],
      credits: { enabled: true, used: '$4.50', limit: '$50.00' },
    })
  })

  it('falls back to macOS keychain when credentials file is absent', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      five_hour: { utilization: 10, resets_at: '2026-06-06T05:00:00Z' },
    }))
    const execFile = vi.fn(async () => ({
      stdout: JSON.stringify({ claudeAiOauth: { accessToken: 'keychain-token' } }),
      stderr: '',
    }))

    const result = await probeClaudeCodeQuota(
      { id: 'claude-code', name: 'Claude Code' },
      {
        fetch: fetchMock,
        readFile: async () => { throw new Error('ENOENT') },
        execFile,
        env: {},
        homeDir: '/Users/tester',
        platform: 'darwin',
        now: () => NOW,
      },
    )

    expect(execFile).toHaveBeenCalledWith(
      'security',
      ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
      expect.any(Object),
    )
    expect(result.status).toBe('ok')
    expect(result.windows).toHaveLength(1)
  })

  it('preserves previous windows when hitting HTTP 429 rate limit', async () => {
    const previous: HarnessQuotaStatus = {
      harness: 'claude-code',
      name: 'Claude Code',
      status: 'ok',
      plan: 'pro',
      windows: [{ id: 'five_hour', label: '5-hour limit', window: '5h', remainingPercent: 80, usedPercent: 20 }],
      fetchedAt: NOW - 10_000,
    }
    const deps: QuotaProbeDeps = {
      fetch: async () => jsonResponse({ error: 'rate_limit' }, 429),
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'raw-oauth-token' },
      platform: 'linux',
      now: () => NOW,
    }

    const result = await probeHarnessQuota({ id: 'claude-code', name: 'Claude Code' }, previous, deps)
    expect(result.status).toBe('rate-limited')
    expect(result.plan).toBe('pro')
    expect(result.windows).toEqual(previous.windows)
  })
})

describe('probeCodexQuota', () => {
  it('reads ~/.codex/auth.json and parses primary, secondary, code review, and credits', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () => jsonResponse({
      plan_type: 'pro',
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 15, limit_window_seconds: 18000, reset_at: 1_784_530_149 },
        secondary_window: { used_percent: 42, limit_window_seconds: 604800, reset_at: 1_785_100_000 },
      },
      code_review_rate_limit: {
        primary_window: { used_percent: 25, limit_window_seconds: 604800, reset_at: 1_785_100_000 },
      },
      credits: { has_credits: true, unlimited: false, balance: '$12.50' },
    }))
    const readFile = vi.fn(async () => JSON.stringify({
      tokens: { access_token: 'codex-jwt', account_id: 'acct-123' },
    }))

    const result = await probeCodexQuota(
      { id: 'codex', name: 'Codex' },
      { fetch: fetchMock, readFile, env: { CODEX_HOME: '/custom/codex' }, now: () => NOW },
    )

    expect(readFile).toHaveBeenCalledWith('/custom/codex/auth.json')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const call = fetchMock.mock.calls[0]
    expect(call?.[0]).toBe('https://chatgpt.com/backend-api/wham/usage')
    expect(call?.[1]?.headers).toMatchObject({
      Authorization: 'Bearer codex-jwt',
      'ChatGPT-Account-Id': 'acct-123',
    })
    expect(result).toEqual({
      harness: 'codex',
      name: 'Codex',
      status: 'ok',
      plan: 'pro',
      fetchedAt: NOW,
      windows: [
        {
          id: 'primary',
          label: '5-hour limit',
          window: '5h',
          remainingPercent: 85,
          usedPercent: 15,
          resetAt: new Date(1_784_530_149 * 1000).toISOString(),
        },
        {
          id: 'secondary',
          label: 'Weekly limit',
          window: 'weekly',
          remainingPercent: 58,
          usedPercent: 42,
          resetAt: new Date(1_785_100_000 * 1000).toISOString(),
        },
        {
          id: 'code_review',
          label: 'Code review',
          window: 'weekly',
          remainingPercent: 75,
          usedPercent: 25,
          resetAt: new Date(1_785_100_000 * 1000).toISOString(),
        },
      ],
      credits: { enabled: true, balance: '$12.50' },
    })
  })

  it('reports unavailable when auth.json is missing', async () => {
    const result = await probeCodexQuota(
      { id: 'codex', name: 'Codex' },
      { readFile: async () => { throw new Error('ENOENT') }, env: {}, homeDir: '/home/tester', now: () => NOW },
    )
    expect(result.status).toBe('unavailable')
    expect(result.windows).toEqual([])
  })
})

describe('collectHarnessQuotas', () => {
  it('collects statuses in target registration order', async () => {
    const result = await collectHarnessQuotas(
      [
        { id: 'claude-code', name: 'Claude Code' },
        { id: 'codex', name: 'Codex' },
        { id: 'antigravity', name: 'Antigravity' },
      ],
      undefined,
      {
        readFile: async () => { throw new Error('ENOENT') },
        execFile: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
        env: {},
        platform: 'linux',
        now: () => NOW,
      },
    )
    expect(result.map(item => item.harness)).toEqual(['claude-code', 'codex', 'antigravity'])
    expect(result.every(item => item.status === 'unavailable')).toBe(true)
  })
})
