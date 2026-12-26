/**
 * Client store coverage for background model-catalog snapshots, explicit refreshes,
 * and reaction to failed probes.
 */

import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { describe, expect, it, vi } from 'vitest'
import { HarnessClientStore } from '../src/client/store.ts'
import type {
  HarnessModelCatalogResult,
  HarnessModelCatalogSnapshot,
} from '../src/types.ts'

function result(harness: string, ids: readonly string[], error?: string): HarnessModelCatalogResult {
  const first = ids[0]
  return {
    harness,
    models: ids.map(id => ({ id, name: id, default: id === ids[0] })),
    ...(first === undefined ? {} : { defaultModel: first }),
    ...(error === undefined ? {} : { error }),
  }
}

function bench() {
  const remote = {
    harness: {
      observeModels: vi.fn((): AsyncIterable<HarnessModelCatalogSnapshot> => (async function* () {
        yield { catalogs: { codex: result('codex', ['cached']) }, checkedAt: 100 }
      })()),
      refreshModels: vi.fn(async (harness: string) => ({
        ok: true as const,
        value: result(harness, ['fresh']),
      })),
      listModels: vi.fn(async (harness: string) => ({
        ok: true as const,
        value: result(harness, ['listed']),
      })),
      listHarnesses: vi.fn(async () => ({
        ok: true as const,
        value: [
          { id: 'standard', name: 'DSH (Standard)', supportsPresets: true },
          { id: 'codex', name: 'Codex', supportsPresets: false },
        ],
      })),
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

describe('HarnessClientStore models', () => {
  it('applies background model snapshots without requesting a fresh probe', async () => {
    const b = bench()
    b.remote.harness.observeModels.mockImplementation(() => (async function* () {
      yield { catalogs: { codex: result('codex', ['first']) }, checkedAt: 100 }
      yield { catalogs: { codex: result('codex', ['second']) }, checkedAt: 200 }
    })())
    const stop = b.store.watchModels()
    await vi.waitFor(() => {
      expect(b.store.store.getSnapshot().catalogs.codex?.data?.models.map(m => m.id)).toEqual(['second'])
    })
    expect(b.remote.harness.listModels).not.toHaveBeenCalled()
    expect(b.remote.harness.refreshModels).not.toHaveBeenCalled()
    stop()
    b.store.dispose()
  })

  it('refreshes on demand and keeps catalog errors visible', async () => {
    const b = bench()
    await b.store.refreshModels('codex')
    expect(b.remote.harness.refreshModels).toHaveBeenCalledWith('codex')
    expect(b.store.store.getSnapshot().catalogs.codex?.data?.models.map(m => m.id)).toEqual(['fresh'])

    b.remote.harness.refreshModels.mockResolvedValueOnce({
      ok: true as const,
      value: result('codex', [], 'discovery timed out'),
    })
    await b.store.refreshModels('codex')
    const failed = b.store.store.getSnapshot().catalogs.codex
    expect(failed?.status).toBe('error')
    expect(failed?.error).toBe('discovery timed out')
    b.store.dispose()
  })

  it('falls back to cached listModels calls when the Host lacks the model stream', async () => {
    const b = bench()
    await b.store.loadHarnesses()
    b.remote.harness.observeModels.mockImplementation(() => {
      throw new RemoteError('gateway/invocation-unavailable', 'missing endpoint', {
        endpoint: 'harness/observeModels',
      })
    })
    const stop = b.store.watchModels()
    await vi.waitFor(() => {
      expect(b.remote.harness.listModels).toHaveBeenCalledWith('codex')
    })
    stop()
    b.store.dispose()
  })
})
