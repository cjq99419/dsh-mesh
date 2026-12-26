/**
 * Client store coverage for background environment snapshots, explicit rechecks,
 * and saved configuration rows.
 */

import { describe, expect, it, vi } from 'vitest'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { HarnessClientStore } from '../src/client/store.ts'
import type {
  HarnessEnvironmentSnapshot,
  HarnessEnvironmentStatus,
} from '../src/types.ts'

function status(id: string, detail = 'Ready'): HarnessEnvironmentStatus {
  return {
    id,
    name: id,
    status: 'ready',
    authenticated: true,
    detail,
    config: { hasApiKey: false },
  }
}

function bench() {
  const remote = {
    harness: {
      observeEnvironments: vi.fn((): AsyncIterable<HarnessEnvironmentSnapshot> => (async function* () {
        yield { statuses: [status('initial')], checkedAt: 100 }
      })()),
      checkEnvironments: vi.fn(async () => ({ ok: true as const, value: [status('rechecked')] })),
      saveConfig: vi.fn(async () => ({ ok: true as const, value: status('codex', 'Saved') })),
      resetConfig: vi.fn(async () => ({ ok: true as const, value: status('codex', 'Reset') })),
    },
  }
  const ctx = {
    remote,
    sessions: { list: { getSnapshot: () => ({ phase: 'ready', ids: [] }), subscribe: () => () => {} } },
    conversation: { moveDraft: () => true },
    uiWorkspace: {},
  }
  return { store: new HarnessClientStore(ctx as never), remote }
}

describe('HarnessClientStore environments', () => {
  it('applies background snapshots without triggering a probe', async () => {
    const b = bench()
    b.remote.harness.observeEnvironments.mockImplementation(() => (async function* () {
      yield { statuses: [status('first')], checkedAt: 100 }
      yield { statuses: [status('second')], checkedAt: 200 }
    })())
    const stop = b.store.watchEnvironments()
    await vi.waitFor(() => {
      expect(b.store.store.getSnapshot().environments).toEqual({
        statuses: [status('second')],
        checkedAt: 200,
      })
    })
    expect(b.remote.harness.checkEnvironments).not.toHaveBeenCalled()
    stop()
    b.store.dispose()
  })

  it('rechecks on demand, publishes the result, and reports failures', async () => {
    const b = bench()
    await b.store.recheckEnvironments()
    const rechecked = b.store.store.getSnapshot().environments
    expect(rechecked.statuses).toEqual([status('rechecked')])
    expect(rechecked.checkedAt).toBeTypeOf('number')

    b.remote.harness.checkEnvironments.mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'harness/error', message: 'probe failed', details: {} },
    } as never)
    await expect(b.store.recheckEnvironments()).rejects.toThrow('probe failed')
    expect(b.store.store.getSnapshot().environments.statuses).toEqual([status('rechecked')])
  })

  it('falls back to a single explicit probe when the Host lacks the environment stream', async () => {
    const b = bench()
    b.remote.harness.observeEnvironments.mockImplementation(() => {
      throw new RemoteError('gateway/invocation-unavailable', 'missing endpoint', {
        endpoint: 'harness/observeEnvironments',
      })
    })
    const stop = b.store.watchEnvironments()
    await vi.waitFor(() => {
      expect(b.store.store.getSnapshot().environments.statuses).toEqual([status('rechecked')])
    })
    expect(b.remote.harness.checkEnvironments).toHaveBeenCalledOnce()
    stop()
    b.store.dispose()
  })

  it('merges saved and reset status rows into the cached snapshot', async () => {
    const b = bench()
    await b.store.saveHarnessConfig({ harness: 'codex', executablePath: '/opt/codex' })
    expect(b.remote.harness.saveConfig).toHaveBeenCalledWith({ harness: 'codex', executablePath: '/opt/codex' })
    expect(b.store.store.getSnapshot().environments.statuses).toEqual([status('codex', 'Saved')])

    await b.store.resetHarnessConfig('codex')
    expect(b.remote.harness.resetConfig).toHaveBeenCalledWith('codex')
    expect(b.store.store.getSnapshot().environments.statuses).toEqual([status('codex', 'Reset')])
  })
})
