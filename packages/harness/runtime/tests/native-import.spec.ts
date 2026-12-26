/** Fork-only native conversation import and legacy binding upgrade. */
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent'
import { inboxProjectionDefinition } from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { HarnessDriver, HarnessSessionState } from '@deepseek-ai/dsh-harness-interface'
import type { SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DriverAgentFactory } from '../src/driver-agent-factory.ts'
import { NativeSync } from '../src/native-sync.ts'
import { HarnessSessionStore } from '../src/store.ts'

const SOURCE = '11111111-1111-4111-8111-111111111111'
const FORK = '22222222-2222-4222-8222-222222222222'

function capabilities() {
  return {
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
  } as const
}

async function setup(driver: HarnessDriver) {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  const store = new HarnessSessionStore()
  const factory = new DriverAgentFactory(
    ctx,
    driver,
    store,
    await ctx.sessionProjections.register(modelSelectionProjectionDefinition),
    await ctx.sessionProjections.register(inboxProjectionDefinition),
  )
  ctx.agents.registerFactory(driver.id, { factory, ownsSession: id => factory.ownsSession(id) })
  const workspaceId = brandString<WorkspaceId>('workspace-dest')
  const workspace = {
    id: workspaceId,
    title: 'Destination',
    defaultEnvironmentId: 'env-dest',
    sessionIds: [] as SessionId[],
    attachSession: async (sessionId: SessionId) => { workspace.sessionIds.push(sessionId) },
  }
  ctx.provide('workspaceRegistry', {
    list: () => [workspace],
    get: (id: WorkspaceId) => id === workspaceId ? workspace : undefined,
    environments: {
      mainDirectory: () => '/work/dest',
    },
  } as never)
  return { ctx, store, workspaceId, workspace }
}

function forkDriver(calls: HarnessSessionState[]): HarnessDriver {
  return {
    id: 'codex',
    displayName: 'Codex',
    capabilities: capabilities(),
    models: async () => ({ models: [] }),
    listSessions: async () => [SOURCE, FORK].map(id => ({ id, cwd: '/work/dest', title: 'Question' })),
    readHistory: async (state) => {
      expect(state.driverSessionId).toBe(FORK)
      return [{ user: 'Question', assistant: 'Answer' }]
    },
    create: async () => { throw new Error('unused') },
    resume: async () => { throw new Error('unused') },
    fork: async (state) => {
      calls.push(state)
      return { ...state, driverSessionId: FORK }
    },
  }
}

describe('NativeSync fork import', () => {
  it('forks the native conversation when forked Session data names its source', async () => {
    const forkCalls: HarnessSessionState[] = []
    const driver = forkDriver(forkCalls)
    const { ctx, store } = await setup(driver)
    const sourceSessionId = brandString<SessionId>('session-external-source')
    await store.set(sourceSessionId, {
      harness: 'codex',
      driverSessionId: SOURCE,
      cwd: '/work/dest',
    })
    const childId = brandString<SessionId>('session-external-fork')
    const data = await ctx.sessionData.create(childId, { cwd: '/work/dest' })

    const handle = await ctx.agents.createFromData(data, {
      factory: 'codex',
      sourceSessionId,
    })

    expect(forkCalls).toEqual([{ driverSessionId: SOURCE, cwd: '/work/dest' }])
    expect(store.get(childId)).toEqual({
      harness: 'codex',
      driverSessionId: FORK,
      forkedFrom: SOURCE,
      cwd: '/work/dest',
    })
    await handle.dispose()
  })

  it('forks the selected conversation once and binds the session to the fork', async () => {
    const forkCalls: HarnessSessionState[] = []
    const driver = forkDriver(forkCalls)
    const { ctx, store, workspaceId } = await setup(driver)
    const sync = new NativeSync(ctx, store, () => [driver])

    const listed = await sync.list()
    expect(listed.threads.map(thread => thread.key)).toContain('codex/' + SOURCE)
    const source = listed.threads.find(thread => thread.key === 'codex/' + SOURCE)
    expect(source?.sessionId).toBeUndefined()

    const id = await sync.importThread('codex/' + SOURCE, workspaceId)
    expect(forkCalls).toEqual([{ driverSessionId: SOURCE, cwd: '/work/dest' }])
    expect(store.get(id)).toEqual({
      harness: 'codex',
      driverSessionId: FORK,
      forkedFrom: SOURCE,
      cwd: '/work/dest',
    })

    expect(await sync.importThread('codex/' + SOURCE, workspaceId)).toBe(id)
    expect(forkCalls).toHaveLength(1)
    const afterImport = await sync.list()
    expect(afterImport.threads.some(thread => thread.key === 'codex/' + FORK)).toBe(false)
    expect(afterImport.threads.find(thread => thread.key === 'codex/' + SOURCE)?.sessionId).toBe(id)
    await sync.close()
  })

  it('upgrades a legacy live-sync binding to an independent fork on startup', async () => {
    const forkCalls: HarnessSessionState[] = []
    const driver = forkDriver(forkCalls)
    const { ctx, store } = await setup(driver)
    const id = brandString<SessionId>('session-legacy-import')
    await store.set(id, {
      harness: 'codex',
      driverSessionId: SOURCE,
      cwd: '/work/dest',
      imported: { count: 1, digest: 'legacy' },
    })
    const sync = new NativeSync(ctx, store, () => [driver])
    await sync.start()
    await sync.close()
    expect(forkCalls).toEqual([{ driverSessionId: SOURCE, cwd: '/work/dest' }])
    expect(store.get(id)).toEqual({
      harness: 'codex',
      driverSessionId: FORK,
      forkedFrom: SOURCE,
      cwd: '/work/dest',
    })
  })

  it('upgrades a taken-over import detected from its imported history', async () => {
    const forkCalls: HarnessSessionState[] = []
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    ctx.provide('sessionData', {
      open: async () => ({
        seq: 1,
        readEvents: async () => [
          { type: 'assistant/message', data: { message: { source: { kind: 'model', provider: 'codex', model: 'imported' } } } },
        ],
      }),
    } as never)
    const store = new HarnessSessionStore()
    const id = brandString<SessionId>('session-detected-import')
    await store.set(id, { harness: 'codex', driverSessionId: SOURCE, cwd: '/work/dest' })
    const sync = new NativeSync(ctx, store, () => [forkDriver(forkCalls)])
    await sync.start()
    await sync.close()
    expect(forkCalls).toEqual([{ driverSessionId: SOURCE, cwd: '/work/dest' }])
    expect(store.get(id)).toEqual({
      harness: 'codex',
      driverSessionId: FORK,
      forkedFrom: SOURCE,
      cwd: '/work/dest',
    })
  })

  it('prevents a second owner from claiming the same external session during persistence', async () => {
    const store = new HarnessSessionStore()
    const first = brandString<SessionId>('session-first')
    const second = brandString<SessionId>('session-second')
    const binding = { harness: 'codex', driverSessionId: SOURCE }
    const writing = store.set(first, binding)
    await expect(store.set(second, binding)).rejects.toMatchObject({ code: 'ACP_SESSION_ALIAS' })
    await writing
    expect(store.get(second)).toBeUndefined()
    await store.set(second, { ...binding, harness: 'claude-code' })
    await store.delete(first)
    await store.set(first, binding)
  })

  it('keeps an unconverted legacy import read-only when the server aliases its source', async () => {
    const driver = { ...forkDriver([]), fork: (state: HarnessSessionState) => Promise.resolve(state) }
    const { ctx, store } = await setup(driver)
    const id = brandString<SessionId>('session-legacy-blocked')
    await store.set(id, { harness: 'codex', driverSessionId: SOURCE, imported: { count: 1, digest: 'legacy' } })
    const sync = new NativeSync(ctx, store, () => [driver])
    await sync.start()
    expect(store.sourceBlocked(id)).toBe(true)
    expect(store.get(id)?.driverSessionId).toBe(SOURCE)
    await sync.close()
  })

  it('hides conversations for drivers without native fork support', async () => {
    const { ctx, store } = await setup(forkDriver([]))
    const sync = new NativeSync(ctx, store, () => [])
    expect((await sync.list()).threads).toEqual([])
    await expect(sync.importThread('codex/' + SOURCE, brandString<WorkspaceId>('workspace-dest')))
      .rejects.toThrow('unsupported')
    await sync.close()
  })
})
