/** Local conversations are forked once into Mesh-owned sessions without touching the source. */
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionLogOffset, type SessionId } from '@deepseek-ai/dsh-session'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { randomUUID } from 'node:crypto'
import type { HarnessDriver, HarnessSessionState } from '@deepseek-ai/dsh-harness-interface'
import { DriverAgent } from './driver-agent.ts'
import { clean, nativeEvents } from './native-history.ts'
import type { HarnessSessionStore } from './store.ts'
import type { HarnessSessionBinding, NativeLibrary, NativeThread } from './types.ts'

function failure(reason: string) {
  return new RemoteError('harness/history', reason, { reason })
}

/** Serialize scans, forks, and legacy import upgrades against the runtime's durable bindings. */
export class NativeSync {
  private readonly stop = new AbortController()
  private tail = Promise.resolve()
  private closed = false

  constructor(
    private readonly ctx: Context,
    private readonly store: HarnessSessionStore,
    private readonly drivers: () => readonly HarnessDriver[],
  ) {}

  private driverFor(harness: string) {
    return this.drivers().find(driver => driver.id === harness)
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const next = this.tail.then(() => {
      if (this.closed) throw failure('closed')
      return job()
    })
    this.tail = next.then(() => {}, () => {})
    return next
  }

  /** Map each source native conversation to its Mesh session, using the fork source when present. */
  private bindings() {
    const map = new Map<string, SessionId>()
    for (const raw of Object.keys(this.store.listAll())) {
      const id = brandString<SessionId>(raw)
      const b = this.store.get(id)
      const source = b?.forkedFrom ?? b?.driverSessionId
      if (b !== undefined && source !== undefined) {
        const key = b.harness + '/' + source
        if (!map.has(key) || !b.forkedFrom) map.set(key, id)
      }
    }
    return map
  }

  /** Native thread ids owned by Mesh forks, hidden from the source import catalog. */
  private forkTargets(): Set<string> {
    const targets = new Set<string>()
    for (const raw of Object.keys(this.store.listAll())) {
      const b = this.store.get(brandString<SessionId>(raw))
      if (b?.forkedFrom !== undefined && b.driverSessionId !== undefined) {
        targets.add(b.harness + '/' + b.driverSessionId)
      }
    }
    return targets
  }

  /** Replace legacy imported bindings with independent forks once on startup.
   * @returns completion after every upgrade attempt.
   */
  start(): Promise<void> {
    const candidates: Array<{ id: SessionId; binding: HarnessSessionBinding }> = []
    for (const raw of Object.keys(this.store.listAll())) {
      const id = brandString<SessionId>(raw)
      const binding = this.store.get(id)
      if (binding !== undefined && binding.forkedFrom === undefined && binding.driverSessionId !== undefined) {
        candidates.push({ id, binding })
      }
    }
    if (candidates.length === 0) return Promise.resolve()
    return this.enqueue(async () => {
      for (const { id } of candidates) {
        try {
          const binding = this.store.get(id)
          if (binding === undefined || binding.forkedFrom !== undefined || binding.driverSessionId === undefined) continue
          if (binding.imported === undefined && !(await this.wasImported(id))) continue
          this.store.blockSource(id)
          await this.upgradeImport(id, binding)
        } catch (error) {
          this.store.blockSource(id)
          this.ctx.logger.warn('Native import upgrade failed for %s: %s', id, String(error))
        }
      }
    }).catch(() => { this.ctx.logger.warn('Native import upgrade failed') })
  }

  private async wasImported(id: SessionId): Promise<boolean> {
    const data = this.ctx.get('sessionData')
    if (data === undefined) return false
    const view = await data.open(id, { mode: 'read' })
    const events = await view.readEvents(SessionLogOffset(0), SessionLogOffset(Math.min(128, view.seq)))
    return events.some(event => event.type === 'assistant/message'
        && event.data.message.source.model === 'imported')
  }

  private async upgradeImport(id: SessionId, binding: HarnessSessionBinding): Promise<void> {
    const sourceId = binding.driverSessionId
    if (sourceId === undefined) return
    const driver = this.driverFor(binding.harness)
    if (driver?.fork === undefined) throw failure('unsupported')
    const forked = await driver.fork({ driverSessionId: sourceId, cwd: binding.cwd ?? process.cwd() }, this.stop.signal)
    const forkId = forked.driverSessionId
    if (forkId === undefined || forkId === sourceId) throw failure('fork')
    const current = this.store.get(id)
    if (current?.driverSessionId !== sourceId) throw failure('binding changed')
    const { imported: _legacy, ...rest } = current
    await this.store.set(id, { ...rest, driverSessionId: forkId, forkedFrom: sourceId })
    this.store.releaseSource(id)
  }

  /**
   * Mirror a Mesh-created Session's archived state into its native thread.
   * Imported copies keep the source client's archive state independent.
   * @param id - DSH Session identity.
   * @param archived - whether the Session is archived.
   * @param signal - cancellation for the native update.
   * @returns completion after the native update attempt.
   */
  async mirrorArchive(id: SessionId, archived: boolean, signal?: AbortSignal): Promise<void> {
    const binding = this.store.get(id)
    if (binding === undefined || binding.driverSessionId === undefined
      || this.store.sourceBlocked(id) || binding.imported !== undefined || binding.forkedFrom !== undefined) return
    const driver = this.driverFor(binding.harness)
    if (driver?.setArchived === undefined) return
    const state: HarnessSessionState = {
      driverSessionId: binding.driverSessionId,
      cwd: binding.cwd ?? process.cwd(),
    }
    try {
      await driver.setArchived(state, archived, signal)
    } catch (error) {
      this.ctx.logger.warn('Native session archive state was not updated for %s: %s', id, String(error))
    }
  }

  /** List completed local threads and allowed workspace destinations.
   * @returns owner-only summaries.
   */
  list(): Promise<NativeLibrary> {
    return this.enqueue(async () => {
      const bindings = this.bindings()
      const forks = this.forkTargets()
      const threads: NativeThread[] = []
      let skipped = 0
      const unavailable: string[] = []
      await Promise.all(this.drivers().map(async (driver) => {
        if (!driver.listSessions || !driver.readHistory || !driver.fork) {
          unavailable.push(driver.displayName)
          return
        }
        try {
          for (const item of await driver.listSessions(this.stop.signal)) {
            const key = driver.id + '/' + item.id
            if (forks.has(key)) continue
            const sessionId = bindings.get(key)
            threads.push({ key, harness: driver.id, cwd: item.cwd, title: clean(item.title || item.id),
              ...(item.updatedAt === undefined ? {} : { updatedAt: item.updatedAt }),
              ...(sessionId === undefined ? {} : { sessionId }),
            })
          }
        } catch (error) {
          unavailable.push(driver.displayName)
          this.ctx.logger.warn('ACP history unavailable for %s: %s', driver.id, String(error))
          skipped++
        }
      }))
      const registry = this.ctx.get('workspaceRegistry')
      const workspaces = registry?.list().map(({ id, title, defaultEnvironmentId }) => ({
        id,
        title,
        path: registry.environments.mainDirectory(defaultEnvironmentId),
      })) ?? []
      return { threads: threads.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)), workspaces, skipped, unavailable }
    })
  }

  /** Fork one selected local thread into a new Mesh-owned session.
   * @param key - catalog key, never used as a path.
   * @param workspaceId - explicit destination.
   * @returns bound session identity.
   */
  importThread(key: string, workspaceId: WorkspaceId): Promise<SessionId> {
    return this.enqueue(() => this.copy(key, workspaceId))
  }

  private async copy(key: string, workspaceId: WorkspaceId): Promise<SessionId> {
    const driver = this.driverFor(key.split('/')[0] ?? '')
    if (!driver?.listSessions || !driver.readHistory || !driver.fork) throw failure('unsupported')
    const registry = this.ctx.get('workspaceRegistry')
    const workspace = registry?.get(workspaceId)
    if (!registry || !workspace) throw failure('workspace')
    const existing = this.bindings().get(key)
    if (existing !== undefined) {
      if (!workspace.sessionIds.includes(existing)) throw failure('workspace')
      if (this.store.sourceBlocked(existing)) throw failure('fork')
      return existing
    }
    const signal = this.stop.signal
    const source = (await driver.listSessions(signal)).find(item => driver.id + '/' + item.id === key)
    if (!source || this.forkTargets().has(key)) throw failure('missing')
    const state = { driverSessionId: source.id, cwd: source.cwd }
    const forked = await driver.fork(state, signal)
    const forkId = forked.driverSessionId
    if (!forkId || forkId === source.id) throw failure('fork')
    const turns = await driver.readHistory(forked, signal)
    if (!turns[0]) throw failure('empty')
    const title = clean(source.title || turns[0].user).slice(0, 80)
    signal.throwIfAborted()
    const workspacePath = registry.environments.mainDirectory(workspace.defaultEnvironmentId)
    const id = brandString<SessionId>('session-' + randomUUID())
    const handle = await this.ctx.agents.create({ sessionId: id, factory: driver.id, meta: { cwd: workspacePath } })
    try {
      const events = nativeEvents(driver.id, turns, 0)
      events.push(['session/title', { title, source: { kind: 'user' }, messageSeqs: [] }])
      const agent = handle.agent
      if (!(agent instanceof DriverAgent) || !agent.importHistory(forkId, 0, events)) throw failure('busy')
    } finally {
      await handle.dispose()
    }
    await this.store.set(id, { harness: driver.id, driverSessionId: forkId, forkedFrom: source.id, cwd: workspacePath })
    if (!workspace.sessionIds.includes(id)) await workspace.attachSession(id)
    return id
  }

  /** Close pending scans before the runtime releases the binding store.
   * @returns settlement of outstanding work.
   */
  async close(): Promise<void> {
    this.closed = true
    this.stop.abort()
    await this.tail
  }
}
