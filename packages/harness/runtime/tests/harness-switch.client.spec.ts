// @vitest-environment jsdom
/**
 * Client-face coverage for switching a blank Session's harness while carrying its composer draft.
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { describe, expect, it, vi } from 'vitest'
import { HarnessClientStore } from '../src/client/store.ts'

const OLD_ID = brandString<SessionId>('session-old')
const NEW_ID = brandString<SessionId>('session-new')
const WORKSPACE_ID = brandString<WorkspaceId>('workspace-1')

function harnessInfo(sessionId: SessionId, harness: string) {
  return {
    sessionId,
    harness,
    name: harness === 'standard' ? 'DSH (Standard)' : harness,
    supportsPresets: harness === 'standard',
  }
}

function bench(currentHarness = 'standard') {
  const order: string[] = []
  const moveDraft = vi.fn((_from: SessionId, _to: SessionId): boolean => {
    order.push('move')
    return true
  })
  const remote = {
    harness: {
      listModels: vi.fn(async () => ({ ok: true as const, value: { harness: 'codex', models: [] } })),
      sessionHarness: vi.fn(async (sessionId: SessionId) => ({ ok: true as const, value: harnessInfo(sessionId, currentHarness) })),
      switchBlankSession: vi.fn(async () => {
        order.push('create')
        return { ok: true as const, value: { sessionId: NEW_ID, harness: 'codex' } }
      }),
      detachBlankSession: vi.fn(async () => {
        order.push('detach')
        return { ok: true as const, value: undefined }
      }),
      disposeBlankSession: vi.fn(async () => {
        order.push('dispose')
        return { ok: true as const, value: undefined }
      }),
    },
  }
  const openSession = vi.fn((target: SessionId, beforeOpen?: (sessionId: SessionId) => void) => {
    order.push('openSession')
    beforeOpen?.(target)
  })
  const openWorkspace = vi.fn(async (_workspaceId: WorkspaceId, beforeOpen?: (sessionId: SessionId) => void) => {
    order.push('openWorkspace')
    beforeOpen?.(NEW_ID)
  })
  const startSession = vi.fn((..._args: unknown[]) => { order.push('startSession') })
  const ctx = {
    remote,
    conversation: { moveDraft },
    uiWorkspace: { openSession, openWorkspace, startSession },
  }
  const store = new HarnessClientStore(ctx as never)
  return { store, order, moveDraft, openSession, openWorkspace, startSession, remote }
}

describe('HarnessClientStore harness switching', () => {
  it('carries the draft to a new external-harness Session before discarding the replaced blank', async () => {
    const b = bench('standard')
    await b.store.selectHarness('codex', OLD_ID, WORKSPACE_ID)
    expect(b.order).toEqual(['create', 'openSession', 'move', 'dispose'])
    expect(b.moveDraft).toHaveBeenCalledWith(OLD_ID, NEW_ID)
    expect(b.remote.harness.disposeBlankSession).toHaveBeenCalledWith(OLD_ID)
  })

  it('keeps the replaced blank when a submission holds its draft', async () => {
    const b = bench('standard')
    b.moveDraft.mockReturnValueOnce(false)
    await b.store.selectHarness('codex', OLD_ID, WORKSPACE_ID)
    expect(b.moveDraft).toHaveBeenCalledWith(OLD_ID, NEW_ID)
    expect(b.remote.harness.disposeBlankSession).not.toHaveBeenCalled()
  })

  it('reports a failed external-harness switch without moving or discarding the draft', async () => {
    const b = bench('standard')
    b.remote.harness.switchBlankSession.mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'harness/not-found', message: 'missing driver', details: {} },
    } as never)
    await b.store.selectHarness('codex', OLD_ID, WORKSPACE_ID)
    expect(b.store.store.getSnapshot().error).toBe('missing driver')
    expect(b.moveDraft).not.toHaveBeenCalled()
    expect(b.openSession).not.toHaveBeenCalled()
    expect(b.remote.harness.disposeBlankSession).not.toHaveBeenCalled()
  })

  it('reports an open failure without discarding the replaced blank', async () => {
    const b = bench('standard')
    b.openSession.mockImplementationOnce(() => { throw new Error('open failed') })
    await b.store.selectHarness('codex', OLD_ID, WORKSPACE_ID)
    expect(b.store.store.getSnapshot().error).toBe('open failed')
    expect(b.remote.harness.disposeBlankSession).not.toHaveBeenCalled()
  })

  it('carries the draft from an external-harness blank to the Standard Session that replaces it', async () => {
    const b = bench('codex')
    await b.store.selectHarness('standard', OLD_ID, WORKSPACE_ID)
    expect(b.order).toEqual(['detach', 'openWorkspace', 'move', 'dispose'])
    expect(b.remote.harness.detachBlankSession).toHaveBeenCalledWith(OLD_ID, WORKSPACE_ID)
    expect(b.moveDraft).toHaveBeenCalledWith(OLD_ID, NEW_ID)
    expect(b.remote.harness.disposeBlankSession).toHaveBeenCalledWith(OLD_ID)
    expect(b.openSession).not.toHaveBeenCalled()
  })

  it('keeps the detached blank when opening the Standard replacement fails', async () => {
    const b = bench('codex')
    b.openWorkspace.mockRejectedValueOnce(new Error('workspace unavailable'))
    await b.store.selectHarness('standard', OLD_ID, WORKSPACE_ID)
    expect(b.store.store.getSnapshot().error).toBe('workspace unavailable')
    expect(b.moveDraft).not.toHaveBeenCalled()
    expect(b.remote.harness.disposeBlankSession).not.toHaveBeenCalled()
  })

  it('reports a non-Error Standard replacement failure', async () => {
    const b = bench('codex')
    b.openWorkspace.mockRejectedValueOnce('refused')
    await b.store.selectHarness('standard', OLD_ID, WORKSPACE_ID)
    expect(b.store.store.getSnapshot().error).toBe('refused')
    expect(b.remote.harness.disposeBlankSession).not.toHaveBeenCalled()
  })

  it('falls back to opening a Session without a Workspace when none was named', async () => {
    const b = bench('codex')
    await b.store.selectHarness('standard', OLD_ID, undefined)
    expect(b.remote.harness.detachBlankSession).toHaveBeenCalledWith(OLD_ID, undefined)
    expect(b.startSession).toHaveBeenCalledWith(undefined, { clearPreviousDraft: false })
    expect(b.moveDraft).not.toHaveBeenCalled()
    expect(b.remote.harness.disposeBlankSession).not.toHaveBeenCalled()
  })

  it('reports a failed detach without opening a replacement', async () => {
    const b = bench('codex')
    b.remote.harness.detachBlankSession.mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'harness/not-blank', message: 'session started', details: {} },
    } as never)
    await b.store.selectHarness('standard', OLD_ID, WORKSPACE_ID)
    expect(b.store.store.getSnapshot().error).toBe('session started')
    expect(b.openWorkspace).not.toHaveBeenCalled()
  })

  it('keeps the replacement when discarding the replaced blank fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const b = bench('standard')
    b.remote.harness.disposeBlankSession.mockRejectedValueOnce(new Error('cleanup failed'))
    await b.store.selectHarness('codex', OLD_ID, WORKSPACE_ID)
    expect(b.openSession).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })

  it('reports a refused discard without losing the replacement Session', async () => {
    const b = bench('standard')
    b.remote.harness.disposeBlankSession.mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'harness/session-started', message: 'session started', details: {} },
    } as never)
    await b.store.selectHarness('codex', OLD_ID, WORKSPACE_ID)
    expect(b.store.store.getSnapshot().error).toBe('session started')
    expect(b.openSession).toHaveBeenCalledOnce()
  })
})
