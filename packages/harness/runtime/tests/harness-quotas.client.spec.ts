/**
 * Client store and formatting coverage for read-only harness quota snapshots.
 */

import { describe, expect, it, vi } from 'vitest'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { formatQuotaReset } from '../src/client/HarnessQuotaCards.tsx'
import { en, zh } from '../src/client/locales.ts'
import { HarnessClientStore } from '../src/client/store.ts'
import type { HarnessQuotaSnapshot, HarnessQuotaStatus } from '../src/types.ts'

function quotaRow(harness: string, remainingPercent: number): HarnessQuotaStatus {
  return {
    harness,
    name: harness,
    status: 'ok',
    windows: [
      {
        id: 'five_hour',
        label: '5-hour limit',
        window: '5h',
        remainingPercent,
        usedPercent: 100 - remainingPercent,
      },
    ],
    fetchedAt: 100,
  }
}

function bench() {
  const refreshed: HarnessQuotaSnapshot = {
    quotas: [quotaRow('codex', 72)],
    checkedAt: 500,
  }
  const remote = {
    harness: {
      observeQuotas: vi.fn((): AsyncIterable<HarnessQuotaSnapshot> => (async function* () {
        yield { quotas: [quotaRow('claude-code', 90)], checkedAt: 100 }
      })()),
      refreshQuotas: vi.fn(async () => ({ ok: true as const, value: refreshed })),
    },
  }
  const ctx = {
    remote,
    sessions: { list: { getSnapshot: () => ({ phase: 'ready', ids: [] }), subscribe: () => () => {} } },
    conversation: { moveDraft: () => true },
    uiWorkspace: {},
  }
  return { store: new HarnessClientStore(ctx as never), remote, refreshed }
}

describe('HarnessClientStore quotas', () => {
  it('applies streamed quota snapshots without forcing a refresh', async () => {
    const b = bench()
    b.remote.harness.observeQuotas.mockImplementation(() => (async function* () {
      yield { quotas: [quotaRow('claude-code', 88)], checkedAt: 100 }
      yield { quotas: [quotaRow('claude-code', 82), quotaRow('antigravity', 95)], checkedAt: 200 }
    })())

    const stop = b.store.watchQuotas()
    await vi.waitFor(() => {
      expect(b.store.store.getSnapshot().quotas).toEqual({
        quotas: [quotaRow('claude-code', 82), quotaRow('antigravity', 95)],
        checkedAt: 200,
      })
    })
    expect(b.remote.harness.refreshQuotas).not.toHaveBeenCalled()
    stop()
    b.store.dispose()
  })

  it('refreshes quotas on demand and preserves state on failure', async () => {
    const b = bench()
    await b.store.refreshQuotas()
    expect(b.store.store.getSnapshot().quotas).toEqual(b.refreshed)

    b.remote.harness.refreshQuotas.mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'harness/error', message: 'quota probe failed', details: {} },
    } as never)
    await expect(b.store.refreshQuotas()).rejects.toThrow('quota probe failed')
    expect(b.store.store.getSnapshot().quotas).toEqual(b.refreshed)
  })

  it('falls back to refreshQuotas when the Host lacks the quota stream', async () => {
    const b = bench()
    b.remote.harness.observeQuotas.mockImplementation(() => {
      throw new RemoteError('gateway/invocation-unavailable', 'missing endpoint', {
        endpoint: 'harness/observeQuotas',
      })
    })

    const stop = b.store.watchQuotas()
    await vi.waitFor(() => {
      expect(b.store.store.getSnapshot().quotas).toEqual(b.refreshed)
    })
    expect(b.remote.harness.refreshQuotas).toHaveBeenCalledOnce()
    stop()
    b.store.dispose()
  })
})

describe('formatQuotaReset', () => {
  const now = Date.parse('2026-12-26T12:00:00Z')
  const tEn = (key: keyof typeof en) => en[key]
  const tZh = (key: keyof typeof zh) => zh[key]

  it('formats days, hours, minutes, and soon labels across locales', () => {
    expect(formatQuotaReset('2026-12-28T15:00:00Z', tEn, now)).toBe('Resets in 2d 3h')
    expect(formatQuotaReset('2026-12-26T16:23:00Z', tZh, now)).toBe('4小时23分后重置')
    expect(formatQuotaReset('2026-12-26T12:15:00Z', tEn, now)).toBe('Resets in 15m')
    expect(formatQuotaReset('2026-12-26T12:00:20Z', tZh, now)).toBe('即将重置')
    expect(formatQuotaReset(undefined, tEn, now)).toBeUndefined()
  })
})
