/** Native archive-state mirroring for Mesh-created conversations. */
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { HarnessDriver, HarnessSessionState } from '@deepseek-ai/dsh-harness-interface'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { NativeSync } from '../src/native-sync.ts'
import { HarnessSessionStore } from '../src/store.ts'

function makeDriver(setArchived?: HarnessDriver['setArchived']): HarnessDriver {
  return {
    id: 'codex',
    displayName: 'Codex',
    capabilities: {
      prompt: true,
      tools: true,
      approvals: false,
      permissions: false,
      models: false,
      commands: false,
      skills: false,
      title: false,
      reasoning: false,
      usage: false,
      resume: true,
      partialMessages: false,
      mcp: false,
      subagents: false,
    },
    models: async () => ({ models: [] }),
    create: async () => { throw new Error('unused') },
    resume: async () => { throw new Error('unused') },
    ...(setArchived === undefined ? {} : { setArchived }),
  }
}

describe('NativeSync archive mirroring', () => {
  it('mirrors archive and unarchive into the Mesh-created native thread', async () => {
    const ctx = new Context()
    const store = new HarnessSessionStore()
    const calls: Array<{ state: HarnessSessionState; archived: boolean; signal: AbortSignal | undefined }> = []
    const driver = makeDriver(async (state, archived, signal) => { calls.push({ state, archived, signal }) })
    const sync = new NativeSync(ctx, store, () => [driver])
    const id = brandString<SessionId>('session-archive-native')
    await store.set(id, { harness: 'codex', driverSessionId: 'thread-1', cwd: '/work' })
    const signal = new AbortController().signal

    await sync.mirrorArchive(id, true, signal)
    await sync.mirrorArchive(id, false, signal)

    expect(calls).toEqual([
      { state: { driverSessionId: 'thread-1', cwd: '/work' }, archived: true, signal },
      { state: { driverSessionId: 'thread-1', cwd: '/work' }, archived: false, signal },
    ])
  })

  it('skips updates without a Mesh-created driver binding and falls back to the Host cwd', async () => {
    const ctx = new Context()
    const store = new HarnessSessionStore()
    const calls: Array<{ state: HarnessSessionState; archived: boolean }> = []
    const driver = makeDriver(async (state, archived) => { calls.push({ state, archived }) })
    const sync = new NativeSync(ctx, store, () => [driver])
    const unsupportedSync = new NativeSync(ctx, store, () => [makeDriver()])
    const unknown = brandString<SessionId>('session-unknown')
    const blank = brandString<SessionId>('session-blank')
    const imported = brandString<SessionId>('session-imported')
    const unsupported = brandString<SessionId>('session-unsupported')
    const noCwd = brandString<SessionId>('session-no-cwd')
    await store.set(blank, { harness: 'codex', cwd: '/work' })
    await store.set(imported, {
      harness: 'codex',
      driverSessionId: 'thread-imported',
      cwd: '/work',
      imported: { count: 1, digest: 'abc' },
    })
    await store.set(unsupported, { harness: 'other', driverSessionId: 'thread-other', cwd: '/work' })
    await store.set(noCwd, { harness: 'codex', driverSessionId: 'thread-no-cwd' })

    await sync.mirrorArchive(unknown, true)
    await sync.mirrorArchive(blank, true)
    await sync.mirrorArchive(imported, true)
    await sync.mirrorArchive(unsupported, true)
    await unsupportedSync.mirrorArchive(unsupported, true)
    expect(calls).toEqual([])

    await sync.mirrorArchive(noCwd, true)
    expect(calls).toEqual([
      { state: { driverSessionId: 'thread-no-cwd', cwd: process.cwd() }, archived: true },
    ])
  })

  it('logs and resolves when the driver update fails', async () => {
    const ctx = new Context()
    const store = new HarnessSessionStore()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const driver = makeDriver(async () => { throw new Error('boom') })
    const sync = new NativeSync(ctx, store, () => [driver])
    const id = brandString<SessionId>('session-failing')
    await store.set(id, { harness: 'codex', driverSessionId: 'thread-fail', cwd: '/work' })

    await expect(sync.mirrorArchive(id, true)).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith(
      'Native session archive state was not updated for %s: %s',
      id,
      'Error: boom',
    )
  })
})
