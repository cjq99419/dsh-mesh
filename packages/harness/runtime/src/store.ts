/**
 * Durable session binding store mapping DSH SessionId to external harness
 * factory id and driver-native session/thread/conversation id.
 *
 * Backed by `ctx.storageDomain` when mounted (persisted across restarts) with
 * an automatic in-memory fallback for minimal test contexts.
 *
 * @module @deepseek-ai/dsh-harness-runtime/store
 */

import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type { HarnessSessionBinding } from './types.ts'

const bindingSchema = z.object({
  harness: z.string().min(1),
  driverSessionId: z.string().min(1).exactOptional(),
  cwd: z.string().min(1).exactOptional(),
  forkedFrom: z.string().min(1).exactOptional(),
  imported: z.object({ count: z.number().int().nonnegative(), digest: z.string() }).exactOptional(),
})

const harnessSessionsDomain = defineDomain({
  name: 'harness_sessions',
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    bindings: domainTable<string, HarnessSessionBinding>(bindingSchema),
  },
})

/** Durable + in-memory cached lookup of external harness session bindings. */
export class HarnessSessionStore {
  private readonly owners = new Map<string, string>()

  private key(binding?: HarnessSessionBinding) {
    return binding?.driverSessionId && JSON.stringify([binding.harness, binding.driverSessionId])
  }

  private readonly blocked = new Set<SessionId>()

  /** Keep an unverified legacy import read-only.
   * @param id - Mesh session identifier.
   */
  blockSource(id: SessionId): void { this.blocked.add(id) }

  /** Allow writes after the independent identifier is durable.
   * @param id - Mesh session identifier.
   */
  releaseSource(id: SessionId): void { this.blocked.delete(id) }

  /** Check whether sending or mirroring would risk writing to an import source.
   * @param id - Mesh session identifier.
   * @returns whether the stored identifier could belong to the original client.
   */
  sourceBlocked(id: SessionId): boolean { return this.blocked.has(id) || this.get(id)?.imported !== undefined }

  private readonly cache = new Map<string, HarnessSessionBinding>()
  private domain: Domain<typeof harnessSessionsDomain> | undefined
  private table: KvTable<string, HarnessSessionBinding> | undefined

  /**
   * Open the durable storage domain when `storageDomain` is mounted.
   * @param ctx - Host plugin context.
   */
  async open(ctx: Context): Promise<void> {
    const storage = ctx.get('storageDomain')
    if (storage === undefined) return
    const domain = await storage.open(harnessSessionsDomain)
    this.domain = domain
    this.table = domain.table('bindings')
    for (const [id, binding] of this.table.entries()) {
      const key = this.key(binding)
      if (!key) continue
      if (this.owners.has(key)) throw new HarnessError('Multiple Mesh sessions share one external session.', 'ACP_SESSION_ALIAS')
      this.owners.set(key, id)
    }
  }

  /**
   * Read one binding from the warm cache without hitting storage.
   * @param sessionId - DSH Session identity.
   * @returns cached binding, or undefined when not yet cached.
   */
  getCached(sessionId: SessionId): HarnessSessionBinding | undefined {
    return this.cache.get(sessionId)
  }

  /**
   * Read one binding from cache or durable storage.
   * @param sessionId - DSH Session identity.
   * @returns stored binding, or undefined when this Session is not owned by an external driver.
   */
  get(sessionId: SessionId): HarnessSessionBinding | undefined {
    const cached = this.cache.get(sessionId)
    if (cached !== undefined) return cached
    if (this.table === undefined) return undefined
    const loaded = this.table.get(sessionId)
    if (loaded !== undefined) this.cache.set(sessionId, loaded)
    return loaded
  }

  /**
   * Persist or update the binding for one Session.
   * @param sessionId - DSH Session identity.
   * @param binding - binding fields to persist.
   */
  async set(sessionId: SessionId, binding: HarnessSessionBinding): Promise<void> {
    const previous = this.key(this.get(sessionId))
    const key = this.key(binding)
    if (key && key !== previous) {
      if (this.owners.has(key)) throw new HarnessError('Another Mesh session owns this external session.', 'ACP_SESSION_ALIAS')
      this.owners.set(key, sessionId)
    }
    try {
      await this.table?.put(sessionId, binding)
    } catch (cause) {
      if (key && key !== previous) this.owners.delete(key)
      throw cause
    }
    if (previous && previous !== key) this.owners.delete(previous)
    this.cache.set(sessionId, binding)
  }

  /**
   * Return all known external SessionId-to-harness mappings from durable storage and cache.
   * @returns Flat map from DSH SessionId to external harness factory id.
   */
  listAll(): Readonly<Record<string, string>> {
    const out: Record<string, string> = {}
    if (this.table !== undefined) {
      for (const [id, binding] of this.table.entries()) {
        out[id] = binding.harness
      }
    }
    for (const [id, binding] of this.cache.entries()) {
      out[id] = binding.harness
    }
    return out
  }

  /**
   * Persist an updated driver-native session/thread/conversation id for an existing binding.
   * @param sessionId - DSH Session identity.
   * @param harness - owning harness factory id.
   * @param driverSessionId - native session id reported by the external driver.
   * @param cwd - optional canonical working directory.
   */
  async updateDriverSessionId(
    sessionId: SessionId,
    harness: string,
    driverSessionId: string,
    cwd?: string,
  ): Promise<void> {
    const prev = this.get(sessionId)
    if (prev !== undefined && prev.harness === harness && prev.driverSessionId === driverSessionId) return
    const next: HarnessSessionBinding = {
      ...(prev?.harness === harness ? prev : {}),
      harness,
      driverSessionId,
      ...(cwd !== undefined ? { cwd } : {}),
    }
    await this.set(sessionId, next)
  }

  /**
   * Remove one binding (for example when detaching an empty placeholder Session).
   * @param sessionId - DSH Session identity.
   */
  async delete(sessionId: SessionId): Promise<void> {
    const key = this.key(this.get(sessionId))
    await this.table?.delete(sessionId)
    if (key) this.owners.delete(key)
    this.blocked.delete(sessionId)
    this.cache.delete(sessionId)
  }

  /** Close the underlying storage domain handle on plugin disposal. */
  async close(): Promise<void> {
    const domain = this.domain
    this.domain = undefined
    this.table = undefined
    this.owners.clear()
    this.blocked.clear()
    this.cache.clear()
    await domain?.close()
  }
}
