/**
 * Independent AgentFactory implementation for a single external HarnessDriver.
 *
 * Manages SessionPreparation, SessionPersistence create/open/repair/close,
 * publication ordering, rollback, and teardown without delegating to AgentLoop.
 *
 * @module @deepseek-ai/dsh-harness-runtime/driver-agent-factory
 */

import { type Context, FiberState } from '@deepseek-ai/cordis'
import type {
  AgentFactory,
  AgentHandle,
  AgentOptions,
  AgentSetup,
  AgentStartRequest,
  CreateAgentFromDataOptions,
  CreateAgentOptions,
  ModelSelectionProjectionState,
  ResumeAgentOptions,
  SessionStartSource,
} from '@deepseek-ai/dsh-agent'
import type { InboxProjectionState } from '@deepseek-ai/dsh-agent-loop'
import type { HarnessDriver } from '@deepseek-ai/dsh-harness-interface'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionData } from '@deepseek-ai/dsh-session-data'
import { SessionPreparation } from '@deepseek-ai/dsh-session-store'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { DriverAgent } from './driver-agent.ts'
import type { HarnessSessionStore } from './store.ts'
import type { SessionLaunchContext } from './types.ts'

const INACTIVE_STATES: ReadonlySet<FiberState> = new Set([
  FiberState.UNLOADING,
  FiberState.DISPOSED,
  FiberState.FAILED,
])

function throwCollectedFailures(failures: readonly unknown[], message: string): void {
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, message)
}

async function raceAbort<T>(operation: PromiseLike<T> | T, signal: AbortSignal, id: SessionId): Promise<T> {
  const toAbortError = (): Error => signal.reason instanceof Error
    ? signal.reason
    : new Error(`agent "${id}" creation aborted`, { cause: signal.reason })
  if (signal.aborted) throw toAbortError()
  const aborted = Promise.withResolvers<never>()
  const listener = (): void => { aborted.reject(toAbortError()) }
  signal.addEventListener('abort', listener, { once: true })
  try {
    return await Promise.race([Promise.resolve(operation), aborted.promise])
  } finally {
    signal.removeEventListener('abort', listener)
  }
}

async function raceAbortCall<T>(
  operation: () => PromiseLike<T> | T,
  signal: AbortSignal,
  id: SessionId,
  releaseAbandoned?: (value: T) => void,
): Promise<T> {
  const isAborted = (): boolean => signal.aborted
  if (isAborted()) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error(`agent "${id}" creation aborted`, { cause: signal.reason })
  }
  const pending = Promise.resolve().then(operation)
  try {
    return await raceAbort(pending, signal, id)
  } catch (error: unknown) {
    if (isAborted() && releaseAbandoned !== undefined) {
      void pending.then(releaseAbandoned, () => undefined)
    }
    throw error
  }
}

interface InitializeDriverAgentOptions {
  readonly session: Session
  readonly data: SessionData
  readonly agentOptions: AgentOptions
  readonly source: SessionStartSource
  readonly initialDriverSessionId?: string | undefined
  readonly setup?: AgentSetup | undefined
  readonly signal?: AbortSignal | undefined
}

/** Independent {@link AgentFactory} for one external {@link HarnessDriver}. */
export class DriverAgentFactory implements AgentFactory {
  private accepting = true
  private readonly teardownAbort = new AbortController()
  private readonly liveAgents = new Set<() => Promise<void>>()
  private readonly liveDriverAgents = new Map<SessionId, DriverAgent>()
  private readonly pendingCreations = new Set<Promise<void>>()

  constructor(
    private readonly hostCtx: Context,
    readonly driver: HarnessDriver,
    private readonly store: HarnessSessionStore,
    private readonly modelProjection: ProjectionHandle<ModelSelectionProjectionState>,
    private readonly inboxProjection: ProjectionHandle<InboxProjectionState>,
    private readonly resolveLaunchContext?: (
      sessionId: SessionId,
      harness: string,
      cwd: string,
    ) => SessionLaunchContext | undefined,
    private readonly resolveScopeParent?: () => Context,
  ) {}

  private isActive(): boolean {
    return this.accepting && !INACTIVE_STATES.has(this.hostCtx.fiber.state)
  }

  private trackAgent(dispose: () => Promise<void>): () => void {
    this.liveAgents.add(dispose)
    return () => { this.liveAgents.delete(dispose) }
  }

  private trackPending(job: Promise<unknown>): void {
    const tracked = job.then(() => undefined, () => undefined)
    this.pendingCreations.add(tracked)
    const forget = (): void => { this.pendingCreations.delete(tracked) }
    void tracked.then(forget, forget)
  }

  /** Stop and drain every live DriverAgent owned by this factory. */
  async dispose(): Promise<void> {
    this.accepting = false
    this.teardownAbort.abort(new Error(`harness factory "${this.driver.id}" is not active`))
    const settlements = await Promise.allSettled([
      ...[...this.liveAgents].map(dispose => dispose()),
      ...this.pendingCreations,
    ])
    const failures: unknown[] = []
    for (const result of settlements) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
    throwCollectedFailures(failures, `harness factory "${this.driver.id}" disposal failed`)
  }

  /** Check whether this factory owns a persisted Session.
   * @param sessionId - Session to look up.
   * @returns Whether the stored driver matches this factory.
   */
  ownsSession(sessionId: SessionId): boolean {
    const binding = this.store.get(sessionId)
    return binding?.harness === this.driver.id
  }

  /**
   * Release the underlying external driver process of an idle live Session without disposing its DSH Agent.
   * @param sessionId - Session whose idle driver subprocess should be closed.
   */
  async closeDriverSession(sessionId: SessionId): Promise<void> {
    const agent = this.liveDriverAgents.get(sessionId)
    if (agent === undefined || agent.status !== 'idle') return
    await agent.releaseDriver()
  }

  async start(ownerCtx: Context, request: AgentStartRequest): Promise<AgentHandle> {
    switch (request.kind) {
      case 'create':
        return this.createAgent(ownerCtx, request)
      case 'data':
        return this.createFromData(ownerCtx, request.data, request)
      case 'resume':
        return this.resume(ownerCtx, {
          resumeSessionId: request.sessionId,
          ...(request.agentOptions === undefined ? {} : { agentOptions: request.agentOptions }),
          ...(request.setup === undefined ? {} : { setup: request.setup }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        })
      default:
        return assertNever(request, 'agent start request')
    }
  }

  private async createAgent(
    ownerCtx: Context,
    options: CreateAgentOptions & { readonly sessionId: SessionId },
  ): Promise<AgentHandle> {
    // Strip DSH agentPreset from external harness sessions so native preset labels never claim them.
    const meta = options.meta === undefined
      ? undefined
      : {
        ...(options.meta.cwd === undefined ? {} : { cwd: options.meta.cwd }),
        ...(options.meta.parentSession === undefined ? {} : { parentSession: options.meta.parentSession }),
        ...(options.meta.origin === undefined ? {} : { origin: options.meta.origin }),
        ...(options.meta.delegationDepth === undefined ? {} : { delegationDepth: options.meta.delegationDepth }),
      }

    const published = (async () => {
      const signal = options.signal
      const data = signal === undefined
        ? await this.hostCtx.sessionData.create(options.sessionId, meta)
        : await raceAbortCall(
          () => this.hostCtx.sessionData.create(options.sessionId, meta, { signal }),
          signal,
          options.sessionId,
          (abandoned) => { void abandoned.close().catch(() => {}) },
        )
      let session: Session
      try {
        session = this.hostCtx.sessions.prepare(data, { mode: 'create' })
      } catch (error: unknown) {
        await data.close().catch(() => {})
        throw error
      }
      using ownedPreparation = SessionPreparation.create(session)
      await this.store.set(options.sessionId, {
        harness: this.driver.id,
        ...(ownedPreparation.session.header.cwd === undefined ? {} : { cwd: ownedPreparation.session.header.cwd }),
      })
      try {
        return await this.initializeAgent(ownerCtx, {
          session: ownedPreparation.session,
          data,
          agentOptions: options.agentOptions ?? {},
          setup: options.setup,
          signal: options.signal,
          source: 'startup',
        })
      } catch (error: unknown) {
        await this.store.delete(options.sessionId).catch(() => {})
        throw error
      }
    })()

    this.trackPending(published)
    return published
  }

  private async createFromData(
    ownerCtx: Context,
    data: SessionData,
    options: CreateAgentFromDataOptions = {},
  ): Promise<AgentHandle> {
    const published = (async () => {
      let session: Session
      try {
        session = this.hostCtx.sessions.prepare(data, { mode: 'create' })
      } catch (error: unknown) {
        await data.close().catch(() => {})
        throw error
      }
      using ownedPreparation = SessionPreparation.create(session)
      const sessionId = ownedPreparation.session.id
      const cwd = ownedPreparation.session.header.cwd
      const source = options.sourceSessionId === undefined ? undefined : this.store.get(options.sourceSessionId)
      let initialDriverSessionId: string | undefined
      let forkedFrom: string | undefined
      try {
        if (options.sourceSessionId !== undefined && (source?.harness !== this.driver.id || !source.driverSessionId)) {
          throw new HarnessError('The source has no matching external session to fork.', 'HARNESS_FORK_UNAVAILABLE')
        }
        if (source?.driverSessionId !== undefined) {
          if (!this.driver.fork || (options.sourceSessionId && this.store.sourceBlocked(options.sourceSessionId))) {
            throw new HarnessError('An independent external fork is unavailable.', 'HARNESS_FORK_UNAVAILABLE')
          }
          const forked = await this.driver.fork({
            driverSessionId: source.driverSessionId,
            cwd: cwd ?? source.cwd ?? process.cwd(),
          }, options.signal)
          const forkId = forked.driverSessionId
          if (forkId === undefined || forkId === source.driverSessionId) {
            throw new HarnessError(`harness "${this.driver.id}" fork returned no new driver session id`, 'HARNESS_FORK_ID')
          }
          initialDriverSessionId = forkId
          forkedFrom = source.driverSessionId
        }
        await this.store.set(sessionId, {
          harness: this.driver.id,
          ...(cwd === undefined ? {} : { cwd }),
          ...(initialDriverSessionId === undefined ? {} : { driverSessionId: initialDriverSessionId }),
          ...(forkedFrom === undefined ? {} : { forkedFrom }),
        })
      } catch (error: unknown) {
        await this.store.delete(sessionId).catch(() => {})
        await data.close().catch(() => {})
        throw error
      }
      try {
        return await this.initializeAgent(ownerCtx, {
          session: ownedPreparation.session,
          data,
          agentOptions: options.agentOptions ?? {},
          setup: options.setup,
          signal: options.signal,
          source: 'startup',
          initialDriverSessionId,
        })
      } catch (error: unknown) {
        await this.store.delete(sessionId).catch(() => {})
        throw error
      }
    })()

    this.trackPending(published)
    return published
  }

  private async resume(ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle> {
    const persistence = this.hostCtx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new Error('cannot resume: session persistence is not configured (load a dsh-session-persistence backend)')
    }
    const id = options.resumeSessionId
    const published = (async () => {
      const ownerAbort = new AbortController()
      const unfollowOwner = ownerCtx.effect(() => () => {
        ownerAbort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`))
      }, `driverFactory.resume-load(${id})`)
      const fused = AbortSignal.any([
        ...(options.signal === undefined ? [] : [options.signal]),
        ownerAbort.signal,
        this.teardownAbort.signal,
      ])
      let data: SessionData | undefined
      let preparation: SessionPreparation | undefined
      try {
        try {
          data = await raceAbortCall(
            () => this.hostCtx.sessionData.open(id, { mode: 'write', signal: fused }),
            fused,
            id,
            (abandoned) => { void abandoned.close() },
          )
          preparation = SessionPreparation.create(this.hostCtx.sessions.prepare(data, { mode: 'restore' }))
          await data.flush()
        } finally {
          await unfollowOwner()
        }
        ownerCtx.fiber.assertActive()
        if (!this.isActive()) throw new Error(`harness factory "${this.driver.id}" is not active`)
        const binding = this.store.get(id)
        if (binding?.harness !== this.driver.id) {
          throw new HarnessError('Missing or mismatched external session binding.', 'HARNESS_SESSION_BINDING')
        }
        const owned = data
        data = undefined
        // External harness sessions own their own runtime and do not mount DSH presets
        // supplied by upstream session-controller's default resume setup.
        return await this.initializeAgent(ownerCtx, {
          session: preparation.session,
          data: owned,
          agentOptions: options.agentOptions ?? {},
          initialDriverSessionId: binding.driverSessionId,
          signal: options.signal,
          source: 'resume',
        })
      } finally {
        preparation?.[Symbol.dispose]()
        await data?.close().catch(() => {})
      }
    })()

    this.trackPending(published)
    return published
  }

  private async initializeAgent(
    ownerCtx: Context,
    options: InitializeDriverAgentOptions,
  ): Promise<AgentHandle> {
    const { session, data, agentOptions, source, initialDriverSessionId, setup, signal: callerSignal } = options
    const id = session.id
    const hostCtx = this.hostCtx

    const abort = new AbortController()
    const onCallerAbort = (): void => {
      abort.abort(callerSignal?.reason instanceof Error
        ? callerSignal.reason
        : new Error(`agent "${id}" creation aborted`, { cause: callerSignal?.reason }))
    }
    const onFactoryTeardown = (): void => { abort.abort(this.teardownAbort.signal.reason) }
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    this.teardownAbort.signal.addEventListener('abort', onFactoryTeardown, { once: true })

    let machine: DriverAgent | undefined
    let detachSession: (() => void) | undefined
    let detachAgent: (() => void) | undefined
    let disposing: Promise<void> | undefined
    let publication: ReturnType<typeof Promise.withResolvers<void>> | undefined
    let ready = false
    const machineReady = Promise.withResolvers<void>()

    const teardown = (): Promise<void> => (disposing ??= (async () => {
      abort.abort(new Error(this.isActive()
        ? `agent "${id}" lifecycle disposed`
        : `harness factory "${this.driver.id}" is not active`))
      callerSignal?.removeEventListener('abort', onCallerAbort)
      this.teardownAbort.signal.removeEventListener('abort', onFactoryTeardown)
      const failures: unknown[] = []
      try {
        if (publication !== undefined) await publication.promise
        if (machine === undefined) await machineReady.promise
        if (machine !== undefined) {
          try {
            machine.cancel({ kind: 'disposed' }, { keepInbox: !ready })
          } catch (error: unknown) {
            failures.push(error)
          }
          await machine.whenIdle()
          try {
            await machine.closeDriver()
          } catch (error: unknown) {
            failures.push(error)
          }
        }
      } catch (error: unknown) {
        failures.push(error)
      }
      try {
        await machine?.scope.dispose()
      } catch (error: unknown) {
        failures.push(error)
      }
      try {
        await data.close()
      } catch (error: unknown) {
        failures.push(error)
      }
      try {
        if (this.liveDriverAgents.get(id) === machine) {
          this.liveDriverAgents.delete(id)
        }
        detachAgent?.()
        detachSession?.()
      } finally {
        untrack()
      }
      throwCollectedFailures(failures, `agent "${id}" disposal failed`)
    })())

    let unfollowScope: (() => Promise<void> | void) | undefined
    let unfollowOwner: () => Promise<void> | void
    const dispose = async (): Promise<void> => {
      try {
        await teardown()
      } finally {
        await Promise.all([unfollowOwner(), unfollowScope?.()])
      }
    }
    const untrack = this.trackAgent(dispose)

    try {
      ownerCtx.fiber.assertActive()
      if (!this.isActive()) throw new Error(`harness factory "${this.driver.id}" is not active`)
      if (callerSignal?.aborted) {
        throw callerSignal.reason instanceof Error
          ? callerSignal.reason
          : new Error(`agent "${id}" creation aborted`, { cause: callerSignal.reason })
      }
      const lastTurn = hostCtx.agents.turnBoundaryOf(session).lastTurn
      const readInbox = this.inboxProjection.readerFor(session)
      const projections = {
        modelSelection: this.modelProjection.readerFor(session),
        inbox: () => readInbox().queues,
      }
      unfollowOwner = ownerCtx.effect(function* (this: DriverAgentFactory) {
        const created = machine = new DriverAgent(
          hostCtx,
          this.driver,
          this.store,
          id,
          agentOptions,
          session,
          projections,
          lastTurn,
          initialDriverSessionId,
          abort.signal,
          this.resolveLaunchContext === undefined
            ? undefined
            : cwd => this.resolveLaunchContext?.(id, this.driver.id, cwd),
          this.resolveScopeParent?.(),
        )
        this.liveDriverAgents.set(id, created)
        machineReady.resolve()
        if (!INACTIVE_STATES.has(hostCtx.fiber.state)) {
          unfollowScope = hostCtx.effect(function* () {
            yield created.scope.rawDispose
            yield () => teardown()
          }, `driverFactory.scope(${id})`)
        }
        yield async () => {
          abort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`))
          try {
            await teardown()
          } finally {
            await unfollowScope?.()
          }
        }
      }.bind(this), `driverFactory.lifecycle(${id})`)
    } catch (error: unknown) {
      machineReady.resolve()
      untrack()
      callerSignal?.removeEventListener('abort', onCallerAbort)
      this.teardownAbort.signal.removeEventListener('abort', onFactoryTeardown)
      await data.close().catch(() => {})
      throw error
    }

    const assertLive = (): void => {
      if (!abort.signal.aborted) return
      throw abort.signal.reason instanceof Error ? abort.signal.reason : new Error(String(abort.signal.reason))
    }

    try {
      if (machine === undefined) throw new Error(`agent "${id}" lifecycle did not construct its driver`)
      const agent = machine
      assertLive()

      return await agent.runMaintenance(async () => {
        publication = Promise.withResolvers<void>()
        try {
          assertLive()
          await data.flush()
          assertLive()
          detachSession = hostCtx.sessions.enter(session)
          hostCtx.sessions.announce(session)
          assertLive()
          const setupCommit = await raceAbort(setup?.(agent.ctx, agent), abort.signal, id)
          assertLive()
          setupCommit?.commit()
          assertLive()
          detachAgent = hostCtx.agents.enter(agent)
          await hostCtx.agents.announce(agent, source, abort.signal)
          assertLive()
          ready = true
          callerSignal?.removeEventListener('abort', onCallerAbort)
          return { agent, dispose }
        } catch (error: unknown) {
          agent.cancel({ kind: 'disposed' }, { keepInbox: true })
          throw error
        } finally {
          publication.resolve()
          publication = undefined
        }
      })
    } catch (error: unknown) {
      await dispose().catch(() => {})
      throw error
    }
  }
}
