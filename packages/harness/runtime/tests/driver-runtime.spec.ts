/**
 * Unit and integration tests for independent DriverAgentFactory, DriverAgent,
 * permission bridging, chronological multi-step tool streaming, and cold resume.
 */

import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent'
import { inboxProjectionDefinition } from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  HARNESS_PROTOCOL_VERSION,
  type HarnessApprovalDecision,
  type HarnessDiagnostics,
  type HarnessDriver,
  type HarnessDriverConfig,
  type HarnessEvent,
  type HarnessModelCatalog,
  type HarnessSession,
  type HarnessSessionCreate,
  type HarnessSessionResume,
  type HarnessSessionState,
  type HarnessTurnInput,
} from '@deepseek-ai/dsh-harness-interface'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { type SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import type {} from '@deepseek-ai/dsh-workspace'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { describe, expect, it, vi } from 'vitest'
import {
  assertReleasedV4Header,
  assertReleasedV4Relationships,
} from '../../../session/session-format-v3-to-v4/src/index.ts'
import { DriverAgent } from '../src/driver-agent.ts'
import { nativeEvents } from '../src/native-history.ts'
import { DriverAgentFactory } from '../src/driver-agent-factory.ts'
import { driverInboxProjectionDefinition } from '../src/driver-inbox.ts'
import { HarnessRuntimeService } from '../src/index.ts'
import {
  buildClaudeAskUserAnswers,
  formatAskUserFollowupText,
  formatHarnessApprovalReason,
  parseClaudeAskUserQuestions,
  permissionModeFor,
} from '../src/permissions.ts'
import { HarnessSessionStore } from '../src/store.ts'

const PROGRESS_UPDATE_GUIDANCE = 'Send the user a 1–2 sentence update before starting and at natural checkpoints so they can follow along. Say what you just found or finished, and what you\'re doing next.'
const FILE_LINK_GUIDANCE = 'For clickable local file links and inline images in this UI, use plain absolute filesystem paths wrapped in angle brackets — e.g. [notes.md](</absolute/path/to/notes.md>), [notes.md:24](</absolute/path/to/notes.md#L24>), or ![Preview](</absolute/path/to/image.png>) — and never use the file:// URI scheme.'
const BASE_DRIVER_GUIDANCE = `${PROGRESS_UPDATE_GUIDANCE}\n\n${FILE_LINK_GUIDANCE}`

function makeFakeDriver(options: {
  id?: string
  displayName?: string
  diagnose?: () => Promise<HarnessDiagnostics>
  configure?: (config: HarnessDriverConfig) => void
  models?: (signal?: AbortSignal) => Promise<HarnessModelCatalog>
  setArchived?: HarnessDriver['setArchived']
  eventsPerTurn: (input: HarnessTurnInput, session: FakeSession) => AsyncIterable<HarnessEvent>
}): {
  driver: HarnessDriver
  created: HarnessSessionCreate[]
  resumed: HarnessSessionResume[]
  permissionChanges: string[]
  modelChanges: string[]
  approvals: HarnessApprovalDecision[]
} {
  const created: HarnessSessionCreate[] = []
  const resumed: HarnessSessionResume[] = []
  const permissionChanges: string[] = []
  const modelChanges: string[] = []
  const approvals: HarnessApprovalDecision[] = []

  const makeSession = (initialState: HarnessSessionState): FakeSession => {
    const session: FakeSession = {
      sessionId: initialState.driverSessionId ?? 'native-1',
      state: initialState,
      send: input => options.eventsPerTurn(input, session),
      approve: async (decision) => { approvals.push(decision) },
      selectModel: async (sel) => { modelChanges.push(sel.model) },
      setPermissionMode: async (mode) => { permissionChanges.push(mode) },
      interrupt: async () => {},
      close: async () => {},
    }
    return session
  }

  const driver: HarnessDriver = {
    id: options.id ?? 'fake-harness',
    displayName: options.displayName ?? 'Fake Harness',
    capabilities: {
      prompt: true,
      tools: true,
      approvals: true,
      permissions: true,
      models: true,
      commands: false,
      skills: false,
      title: false,
      reasoning: true,
      usage: true,
      resume: true,
      partialMessages: true,
      mcp: false,
      subagents: false,
    },
    models: async (signal): Promise<HarnessModelCatalog> => (
      options.models !== undefined
        ? options.models(signal)
        : {
          models: [{ id: 'fake-model-1', name: 'Fake Model 1', default: true }],
          default: { model: 'fake-model-1' },
        }
    ),
    create: async (input) => {
      created.push(input)
      return makeSession({
        driverSessionId: 'native-session-xyz',
        cwd: input.cwd,
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
      })
    },
    resume: async (input) => {
      resumed.push(input)
      return makeSession(input.state)
    },
    ...(options.diagnose === undefined ? {} : { diagnose: options.diagnose }),
    ...(options.configure === undefined ? {} : { configure: options.configure }),
    ...(options.setArchived === undefined ? {} : { setArchived: options.setArchived }),
  }

  return { driver, created, resumed, permissionChanges, modelChanges, approvals }
}

type FakeSession = HarnessSession

describe('DriverAgentFactory and DriverAgent (independent of AgentLoop and LlmRuntime)', () => {
  it('runs a multi-step streaming turn with tool call/result, usage, and ignores internal inject notices', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)

    const modelProj = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
    const inboxProj = await ctx.sessionProjections.register(driverInboxProjectionDefinition)
    const store = new HarnessSessionStore()

    const fake = makeFakeDriver({
      id: 'claude-code',
      displayName: 'Claude Code',
      async *eventsPerTurn(input) {
        const now = Date.now()
        yield {
          type: 'message/delta',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          turnId: input.turnId,
          messageId: 'm1',
          block: 'reasoning',
          delta: 'Checking workspace...',
        }
        yield {
          type: 'tool/call',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          turnId: input.turnId,
          callId: 'call-1',
          name: 'Bash',
          input: { command: 'echo ok' },
        }
        yield {
          type: 'tool/result',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          turnId: input.turnId,
          callId: 'call-1',
          content: 'ok',
        }
        yield {
          type: 'message/delta',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          turnId: input.turnId,
          messageId: 'm2',
          block: 'text',
          delta: 'All done!',
        }
        yield {
          type: 'usage',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          inputTokens: 120,
          outputTokens: 30,
        }
        yield {
          type: 'turn/ended',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          turnId: input.turnId,
          reason: 'completed',
        }
      },
    })

    const factory = new DriverAgentFactory(ctx, fake.driver, store, modelProj, inboxProj)
    ctx.agents.registerFactory('claude-code', {
      factory,
      ownsSession: sessionId => factory.ownsSession(sessionId),
    })

    const sessionId = brandString<SessionId>('session-driver-1')
    const handle = await ctx.agents.create({
      sessionId,
      factory: 'claude-code',
      meta: { cwd: process.cwd(), agentPreset: 'standard' },
      agentOptions: { provider: 'claude-code', model: 'fake-model-1' },
    })

    // External harness factory strips DSH agentPreset so upstream AgentPresetLabel stays hidden.
    expect(handle.agent.session.header.agentPreset).toBeUndefined()

    // Internal DSH notices injected into DriverAgent are ignored (never trigger spurious work).
    handle.agent.inject(createUserMessage({
      content: [{ type: 'text', text: 'internal approval policy notice' }],
      source: { kind: 'system' } as never,
    }))
    expect(handle.agent.inbox.nextStep).toHaveLength(0)

    const streamFrames: string[] = []
    ctx.on('agent/assistant-stream', ({ frame }) => {
      streamFrames.push(frame.type)
    })

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Run echo ok' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    // Verify chronological two-step transcript AND strict V4 format reload compatibility
    // (including canonical tool/call -> tool/result lifecycle with sourceEventSeqs).
    const events = handle.agent.session.snapshotEvents()
    const types = events.map(e => e.type)
    expect(types).toContain('turn/start')
    expect(types).toContain('user/message')
    expect(types).toContain('tool/call')
    expect(types).toContain('tool/result')
    expect(types).toContain('turn/end')
    expect(events.filter(e => e.type === 'assistant/message')).toHaveLength(2)
    expect(events.filter(e => e.type === 'step/start')).toHaveLength(2)
    expect(streamFrames).toContain('start')
    expect(streamFrames).toContain('chunk')
    expect(streamFrames).toContain('end')

    // Must pass strict released V4 header & relationship validation (prevents SessionFormatError on disk reload).
    const v4Header = {
      delegationDepth: 0,
      ...handle.agent.session.header,
    }
    expect(() => { assertReleasedV4Header(v4Header) }).not.toThrow()
    expect(() => {
      assertReleasedV4Relationships(
        { header: v4Header, events, inheritedEventCount: 0 } as never,
        new Set(types),
      )
    }).not.toThrow()

    // Native driver session id was persisted in HarnessSessionStore for cold resume.
    const stored = store.get(sessionId)
    expect(stored?.harness).toBe('claude-code')
    expect(stored?.driverSessionId).toBe('native-session-xyz')
    expect(factory.ownsSession(sessionId)).toBe(true)

    await handle.dispose()
    await factory.dispose()
  })

  it('translates permission presets, approval reasons, and Claude AskUserQuestion cleanly', () => {
    expect(permissionModeFor('claude-code', 'danger-full-access')).toBe('bypassPermissions')
    expect(permissionModeFor('claude-code', 'read-only')).toBe('plan')
    expect(permissionModeFor('claude-code', 'workspace-write')).toBe('acceptEdits')
    expect(permissionModeFor('codex', 'read-only')).toBe('read-only')
    expect(permissionModeFor('codex', 'danger-full-access')).toBe('agent-full-access')
    expect(permissionModeFor('antigravity', 'danger-full-access')).toBe('yolo')
    expect(permissionModeFor('antigravity', 'read-only')).toBe('plan')
    expect(permissionModeFor('antigravity', 'workspace-write')).toBe('accept-edits')

    const reason = formatHarnessApprovalReason({
      type: 'approval-request',
      protocolVersion: HARNESS_PROTOCOL_VERSION,
      time: Date.now(),
      requestId: 'r1',
      turnId: 't1',
      name: 'Bash',
      input: { command: 'rm -rf ./tmp' },
      options: [],
    })
    expect(reason).toContain('Command: rm -rf ./tmp')

    const parsed = parseClaudeAskUserQuestions({
      questions: [
        {
          question: 'Pick a language',
          header: 'Language',
          options: [{ label: 'TypeScript', description: 'Typed JS' }, { label: 'Python' }],
          multiSelect: false,
        },
      ],
    })
    expect(parsed?.items).toHaveLength(1)
    expect(parsed?.items[0]?.question).toBe('Pick a language')
    const updated = buildClaudeAskUserAnswers(parsed!, {
      answers: [{ id: 'q_0', selected: ['TypeScript'] }],
    })
    expect(updated['answers']).toEqual({ 'Pick a language': 'TypeScript' })
    expect(formatAskUserFollowupText(parsed!, {
      answers: [{ id: 'q_0', selected: ['TypeScript'], custom: 'With strict mode' }],
    })).toBe('> Pick a language\n\nTypeScript, With strict mode')
    expect(formatAskUserFollowupText(parsed!, {
      answers: [{ id: 'q_0', selected: [], custom: '   ' }],
    })).toBeUndefined()
  })

  it('probes all drivers in parallel with the standard inbox already registered', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('typert', {
      register: () => () => {},
      registerMethod: () => () => {},
      registerService: () => () => {},
    } as never)

    await ctx.sessionProjections.register(inboxProjectionDefinition)
    const readyDriver = makeFakeDriver({
      id: 'fake-ready',
      displayName: 'Fake Ready',
      diagnose: async () => ({
        status: 'ready',
        executablePath: '/usr/local/bin/fake',
        version: '1.2.3',
        authenticated: true,
        detail: 'Signed in via OAuth',
      }),
      eventsPerTurn: async function* () {},
    })
    const authDriver = makeFakeDriver({
      id: 'fake-auth',
      displayName: 'Fake Needs Auth',
      diagnose: async () => ({
        status: 'needs-auth',
        executablePath: '/usr/local/bin/fake-auth',
        authenticated: false,
        detail: 'Not logged in',
        hint: 'Run `fake-auth login`',
      }),
      eventsPerTurn: async function* () {},
    })
    const failingDriver = makeFakeDriver({
      id: 'fake-err',
      displayName: 'Fake Error',
      diagnose: async () => {
        throw new Error('probe timed out')
      },
      eventsPerTurn: async function* () {},
    })
    const fallbackDriver = makeFakeDriver({
      id: 'fake-basic',
      displayName: 'Fake Basic',
      eventsPerTurn: async function* () {},
    })

    await ctx.plugin(HarnessRuntimeService, {
      drivers: [
        readyDriver.driver,
        authDriver.driver,
        failingDriver.driver,
        fallbackDriver.driver,
      ],
    })

    const results = await ctx.harnessRuntime.checkEnvironments()
    expect(results).toEqual([
      {
        id: 'fake-ready',
        name: 'Fake Ready',
        status: 'ready',
        executablePath: '/usr/local/bin/fake',
        version: '1.2.3',
        authenticated: true,
        detail: 'Signed in via OAuth',
        config: { hasApiKey: false },
      },
      {
        id: 'fake-auth',
        name: 'Fake Needs Auth',
        status: 'needs-auth',
        executablePath: '/usr/local/bin/fake-auth',
        authenticated: false,
        detail: 'Not logged in',
        hint: 'Run `fake-auth login`',
        config: { hasApiKey: false },
      },
      {
        id: 'fake-err',
        name: 'Fake Error',
        status: 'error',
        authenticated: false,
        detail: 'probe timed out',
        rawError: 'probe timed out',
        config: { hasApiKey: false },
      },
      {
        id: 'fake-basic',
        name: 'Fake Basic',
        status: 'ready',
        authenticated: true,
        detail: 'Driver mounted',
        config: { hasApiKey: false },
      },
    ])
  })

  it('serves cached environment snapshots from the background heartbeat without probing on subscribe', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('typert', {
      register: () => () => {},
      registerMethod: () => () => {},
      registerService: () => () => {},
    } as never)

    let probes = 0
    const driver = makeFakeDriver({
      id: 'fake-heartbeat',
      displayName: 'Fake Heartbeat',
      diagnose: async () => {
        probes += 1
        return {
          status: 'ready',
          executablePath: '/usr/local/bin/fake-heartbeat',
          authenticated: true,
        }
      },
      eventsPerTurn: async function* () {},
    })
    await ctx.plugin(HarnessRuntimeService, {
      drivers: [driver.driver],
      environmentCheckIntervalMs: 1000,
    })

    const firstAbort = new AbortController()
    const first = ctx.harnessRuntime.observeEnvironments(firstAbort.signal)[Symbol.asyncIterator]()
    const nextLoaded = async (): Promise<Awaited<ReturnType<typeof first.next>>> => {
      for (;;) {
        const next = await first.next()
        if (next.done === true) throw new Error('environment stream ended')
        if (next.value.checkedAt !== undefined) return next
      }
    }
    const initial = await nextLoaded()
    expect(initial.done).toBe(false)
    if (initial.done === true) throw new Error('environment stream ended')
    expect(initial.value.statuses.map(status => status.id)).toEqual(['fake-heartbeat'])
    expect(probes).toBe(1)

    const secondAbort = new AbortController()
    const second = ctx.harnessRuntime.observeEnvironments(secondAbort.signal)[Symbol.asyncIterator]()
    const cached = await second.next()
    expect(cached.done).toBe(false)
    if (cached.done === true) throw new Error('environment stream ended')
    expect(cached.value.checkedAt).toBe(initial.value.checkedAt)
    expect(probes).toBe(1)
    secondAbort.abort()

    const refreshed = await nextLoaded()
    if (refreshed.done === true) throw new Error('environment stream ended')
    await vi.waitFor(() => { expect(probes).toBe(2) })
    expect(refreshed.value.checkedAt).toBeGreaterThan(initial.value.checkedAt ?? 0)

    firstAbort.abort()
    await ctx.fiber.dispose()
  })

  it('saves, redacts, resets driver config live, and tracks onboarding completion', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('typert', {
      registerRemote: () => () => {},
    } as never)

    let activeConfig: HarnessDriverConfig = {}
    const configurableDriver = makeFakeDriver({
      id: 'fake-configurable',
      displayName: 'Fake Configurable',
      configure: (cfg) => { activeConfig = cfg },
      diagnose: async () => ({
        status: activeConfig.apiKey ? 'ready' : 'needs-auth',
        executablePath: activeConfig.executablePath ?? '/usr/bin/fake',
        authenticated: Boolean(activeConfig.apiKey),
        detail: activeConfig.apiKey ? 'Authenticated via API key' : 'Sign in required',
      }),
      eventsPerTurn: async function* () {},
    })

    await ctx.plugin(HarnessRuntimeService, { drivers: [configurableDriver.driver] })

    expect(await ctx.harnessRuntime.getOnboardingState()).toEqual({ completed: false })
    expect(await ctx.harnessRuntime.completeOnboarding()).toEqual({ completed: true })
    expect(await ctx.harnessRuntime.getOnboardingState()).toEqual({ completed: true })

    const updated = await ctx.harnessRuntime.saveConfig({
      harness: 'fake-configurable',
      executablePath: '/opt/custom/fake',
      apiKey: 'sk-ant-secret-9876',
      baseUrl: 'https://proxy.example.com',
      defaultModel: 'custom-model',
      extraEnv: { HTTP_PROXY: 'http://127.0.0.1:7890' },
    })

    expect(activeConfig).toEqual({
      executablePath: '/opt/custom/fake',
      apiKey: 'sk-ant-secret-9876',
      baseUrl: 'https://proxy.example.com',
      defaultModel: 'custom-model',
      extraEnv: { HTTP_PROXY: 'http://127.0.0.1:7890' },
    })
    expect(updated.status).toBe('ready')
    expect(updated.config).toEqual({
      executablePath: '/opt/custom/fake',
      hasApiKey: true,
      apiKeyPreview: 'sk-••••9876',
      baseUrl: 'https://proxy.example.com',
      defaultModel: 'custom-model',
      extraEnv: { HTTP_PROXY: 'http://127.0.0.1:7890' },
    })

    const reset = await ctx.harnessRuntime.resetConfig('fake-configurable')
    expect(activeConfig).toEqual({})
    expect(reset.status).toBe('needs-auth')
    expect(reset.config).toEqual({ hasApiKey: false })
  })

  it('forwards image and file attachments from ctx.attachments and bridges approval requests', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)

    const imgBytes = new Uint8Array([137, 80, 78, 71])
    ctx.provide('attachments', {
      imageHostPath: () => '/tmp/dsh-att/img-1.png',
      fileHostPath: () => '/tmp/dsh-att/notes.md',
      readImage: async (ref: { mediaType: string }) => ({
        ref,
        data: imgBytes,
      }),
    } as never)

    const approvalRequests: Array<{ toolName: string; reason: string }> = []
    ctx.provide('approval', {
      request: async (req: { toolName: string; reason: string }) => {
        approvalRequests.push({ toolName: req.toolName, reason: req.reason })
        return 'allowed-once'
      },
    } as never)

    const modelProj = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
    const inboxProj = await ctx.sessionProjections.register(driverInboxProjectionDefinition)
    const store = new HarnessSessionStore()

    let receivedInput: HarnessTurnInput | undefined
    const fake = makeFakeDriver({
      id: 'codex',
      displayName: 'Codex',
      async *eventsPerTurn(input) {
        receivedInput = input
        const now = Date.now()
        yield {
          type: 'approval-request',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          requestId: 'codex-req-1',
          turnId: input.turnId,
          callId: 'call-shell-1',
          name: 'shell',
          input: { command: 'ls -la' },
          description: 'List directory',
          options: [
            { id: 'accept', label: '允许', kind: 'allow' },
            { id: 'decline', label: '拒绝', kind: 'deny' },
          ],
        }
        yield {
          type: 'message/delta',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          turnId: input.turnId,
          messageId: 'm1',
          block: 'text',
          delta: 'Got attachments',
        }
        yield {
          type: 'turn/ended',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          turnId: input.turnId,
          reason: 'completed',
        }
      },
    })

    const factory = new DriverAgentFactory(ctx, fake.driver, store, modelProj, inboxProj)
    ctx.agents.registerFactory('codex', {
      factory,
      ownsSession: sessionId => factory.ownsSession(sessionId),
    })

    const sessionId = brandString<SessionId>('session-att-1')
    const handle = await ctx.agents.create({
      sessionId,
      factory: 'codex',
      meta: { cwd: process.cwd() },
      agentOptions: { provider: 'codex', model: 'default' },
    })

    handle.agent.followup(createUserMessage({
      content: [
        { type: 'text', text: 'Check these' },
        {
          type: 'image',
          attachment: {
            attachmentId: brandString('att-img-1') as never,
            mediaType: 'image/png',
            bytes: imgBytes.byteLength,
            width: 10,
            height: 10,
            name: 'screenshot.png',
          },
        },
        {
          type: 'file',
          attachment: {
            attachmentId: brandString('att-file-1') as never,
            bytes: 42,
            name: 'notes.md',
          },
        },
      ],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(receivedInput?.text).toBe('Check these')
    expect(receivedInput?.attachments).toEqual([
      {
        kind: 'image',
        mediaType: 'image/png',
        name: 'screenshot.png',
        path: '/tmp/dsh-att/img-1.png',
        data: imgBytes,
      },
      {
        kind: 'file',
        name: 'notes.md',
        path: '/tmp/dsh-att/notes.md',
      },
    ])
    expect(approvalRequests).toEqual([
      { toolName: 'shell', reason: 'List directory\nCommand: ls -la' },
    ])
    expect(fake.approvals).toEqual([
      { requestId: 'codex-req-1', optionId: 'accept' },
    ])

    await handle.dispose()
    await factory.dispose()
  })

  it('injects per-session launch context and releases idle driver sessions for transparent cold resume', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('typert', {
      register: () => () => {},
      registerMethod: () => () => {},
      registerService: () => () => {},
    } as never)

    let closeCalls = 0
    const created: HarnessSessionCreate[] = []
    const resumed: HarnessSessionResume[] = []
    const makeSession = (state: HarnessSessionState): FakeSession => ({
      sessionId: state.driverSessionId ?? 'native-ctx-1',
      state,
      async *send(input) {
        yield {
          type: 'turn/ended',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: Date.now(),
          turnId: input.turnId,
          reason: 'completed',
        }
      },
      approve: async () => {},
      selectModel: async () => {},
      setPermissionMode: async () => {},
      interrupt: async () => {},
      close: async () => { closeCalls += 1 },
    })

    const driver: HarnessDriver = {
      id: 'fake-ctx',
      displayName: 'Fake Ctx',
      capabilities: {
        prompt: true,
        tools: true,
        approvals: false,
        permissions: true,
        models: true,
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
      models: async () => ({
        models: [{ id: 'm1', name: 'M1', default: true }],
        default: { model: 'm1' },
      }),
      create: async (input) => {
        created.push(input)
        return makeSession({ driverSessionId: 'native-ctx-1', cwd: input.cwd })
      },
      resume: async (input) => {
        resumed.push(input)
        return makeSession(input.state)
      },
    }

    await ctx.plugin(HarnessRuntimeService, { drivers: [driver] })

    let tokenCounter = 0
    const unregister = ctx.harnessRuntime.registerSessionContextProvider(({ sessionId }) => ({
      env: {
        PATH: '/tmp/mesh-bin',
        DSH_SESSION_ID: sessionId,
        DSH_MESH_TOKEN: `tok-${String(++tokenCounter)}`,
      },
      mcpServers: {
        dshm: {
          command: '/usr/local/bin/node',
          args: ['/tmp/mesh-cli.js', 'mcp'],
          env: { DSH_SESSION_ID: sessionId, DSH_MESH_TOKEN: `tok-${String(tokenCounter)}` },
          autoApprove: true,
        },
      },
      instructionsAppend: '[Mesh] Use dshm guide when delegating.',
    }))

    const sessionId = brandString<SessionId>('session-ctx-1')
    const handle = await ctx.agents.create({
      sessionId,
      factory: 'fake-ctx',
      meta: { cwd: process.cwd() },
    })

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'First turn' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(created).toHaveLength(1)
    expect(created[0]?.env).toEqual({
      PATH: '/tmp/mesh-bin',
      DSH_SESSION_ID: sessionId,
      DSH_MESH_TOKEN: 'tok-1',
    })
    expect(created[0]?.mcpServers).toEqual({
      dshm: {
        command: '/usr/local/bin/node',
        args: ['/tmp/mesh-cli.js', 'mcp'],
        env: { DSH_SESSION_ID: sessionId, DSH_MESH_TOKEN: 'tok-1' },
        autoApprove: true,
      },
    })
    expect(created[0]?.instructionsAppend)
      .toBe(`${BASE_DRIVER_GUIDANCE}\n\n[Mesh] Use dshm guide when delegating.`)

    await ctx.harnessRuntime.closeDriverSession(sessionId)
    expect(closeCalls).toBe(1)

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Second turn after dormant release' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(resumed).toHaveLength(1)
    expect(resumed[0]?.env?.['DSH_MESH_TOKEN']).toBe('tok-2')
    expect(resumed[0]?.mcpServers?.['dshm']?.env?.['DSH_MESH_TOKEN']).toBe('tok-2')
    expect(resumed[0]?.instructionsAppend)
      .toBe(`${BASE_DRIVER_GUIDANCE}\n\n[Mesh] Use dshm guide when delegating.`)

    unregister()
    await ctx.harnessRuntime.closeDriverSession(sessionId)
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Third turn after unregister' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(resumed).toHaveLength(2)
    expect(resumed[1]?.env).toBeUndefined()
    expect(resumed[1]?.mcpServers).toBeUndefined()
    expect(resumed[1]?.instructionsAppend).toBe(BASE_DRIVER_GUIDANCE)

    await handle.dispose()
    await ctx.fiber.dispose()
  })

  it('listSessionHarnesses returns external session bindings and omits standard sessions', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('typert', {
      register: () => () => {},
      registerMethod: () => () => {},
      registerService: () => () => {},
    } as never)

    const fake = makeFakeDriver({
      eventsPerTurn: async function* (input) {
        yield {
          type: 'turn/ended',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: Date.now(),
          turnId: input.turnId,
          reason: 'completed',
        }
      },
    })

    await ctx.plugin(HarnessRuntimeService, { drivers: [fake.driver] })

    const stdData = await ctx.sessionData.create(brandString<SessionId>('session-std-list-1'))
    const stdSession = ctx.sessions.prepare(stdData, { mode: 'create' })
    const detachStd = ctx.sessions.enter(stdSession)
    const extId = brandString<SessionId>('session-ext-list-1')
    const extHandle = await ctx.agents.create({
      sessionId: extId,
      factory: 'fake-harness',
      meta: { cwd: process.cwd() },
    })

    const map = await ctx.harnessRuntime.listSessionHarnesses()
    expect(map[extId]).toBe('fake-harness')
    expect(map[stdSession.id]).toBeUndefined()

    detachStd()
    await stdData.close()
    await extHandle.dispose()
    await ctx.fiber.dispose()
  })

  it('listModels deduplicates concurrent model discovery probes via modelInflight', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('typert', {
      register: () => () => {},
      registerMethod: () => () => {},
      registerService: () => () => {},
    } as never)

    let calls = 0
    let release!: (catalog: HarnessModelCatalog) => void
    const gate = new Promise<HarnessModelCatalog>((resolve) => {
      release = resolve
    })
    const fake = makeFakeDriver({
      models: async () => {
        calls += 1
        return gate
      },
      eventsPerTurn: async function* (input) {
        yield {
          type: 'turn/ended',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: Date.now(),
          turnId: input.turnId,
          reason: 'completed',
        }
      },
    })

    await ctx.plugin(HarnessRuntimeService, { drivers: [fake.driver] })

    const pending = Promise.all([
      ctx.harnessRuntime.listModels('fake-harness'),
      ctx.harnessRuntime.listModels('fake-harness'),
    ])
    expect(calls).toBe(1)

    release({
      models: [{ id: 'm-fast', name: 'Fast Model', default: true }],
      default: { model: 'm-fast' },
    })
    const [first, second] = await pending
    expect(first.models.map(m => m.id)).toEqual(['m-fast'])
    expect(second.models.map(m => m.id)).toEqual(['m-fast'])

    const cached = await ctx.harnessRuntime.listModels('fake-harness')
    expect(cached.defaultModel).toBe('m-fast')
    expect(calls).toBe(1)

    await ctx.fiber.dispose()
  })

  it('switchBlankSession returns without waiting for slow model discovery', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('typert', {
      register: () => () => {},
      registerMethod: () => () => {},
      registerService: () => () => {},
    } as never)

    let release!: (catalog: HarnessModelCatalog) => void
    let modelsSettled = false
    const fake = makeFakeDriver({
      models: () => new Promise<HarnessModelCatalog>((resolve) => {
        release = (catalog) => {
          modelsSettled = true
          resolve(catalog)
        }
      }),
      eventsPerTurn: async function* (input) {
        yield {
          type: 'turn/ended',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: Date.now(),
          turnId: input.turnId,
          reason: 'completed',
        }
      },
    })

    await ctx.plugin(HarnessRuntimeService, { drivers: [fake.driver] })

    const switched = await ctx.harnessRuntime.switchBlankSession({
      harness: 'fake-harness',
      cwd: process.cwd(),
    })
    expect(switched.harness).toBe('fake-harness')
    expect(modelsSettled).toBe(false)

    release({
      models: [{ id: 'm-late', name: 'Late Model', default: true }],
      default: { model: 'm-late' },
    })
    await ctx.fiber.dispose()
  })

  it('serves cached model catalogs and reports failed refreshes alongside the last good catalog', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('typert', {
      register: () => () => {},
      registerMethod: () => () => {},
      registerService: () => () => {},
    } as never)

    let calls = 0
    const driver = makeFakeDriver({
      id: 'fake-models',
      displayName: 'Fake Models',
      models: async () => {
        calls += 1
        if (calls === 1) {
          return {
            models: [{ id: 'm-good', name: 'Good Model', default: true }],
            default: { model: 'm-good' },
          }
        }
        return {
          models: [{ id: 'default', name: 'Default (Fake)', default: true }],
          default: { model: 'default' },
          error: 'discovery timed out',
        }
      },
      eventsPerTurn: async function* () {},
    })
    await ctx.plugin(HarnessRuntimeService, {
      drivers: [driver.driver],
      modelRefreshIntervalMs: 1000,
    })

    const abort = new AbortController()
    const stream = ctx.harnessRuntime.observeModels(abort.signal)[Symbol.asyncIterator]()
    let snapshot = await stream.next()
    while (!snapshot.done && snapshot.value.checkedAt === undefined) {
      snapshot = await stream.next()
    }
    if (snapshot.done) throw new Error('model stream ended')
    expect(snapshot.value.catalogs['fake-models']?.models.map(m => m.id)).toEqual(['m-good'])
    expect(calls).toBe(1)

    const cached = await ctx.harnessRuntime.listModels('fake-models')
    expect(cached.models.map(m => m.id)).toEqual(['m-good'])
    expect(calls).toBe(1)

    await vi.waitFor(() => { expect(calls).toBeGreaterThanOrEqual(2) }, { timeout: 5000, interval: 50 })
    const afterFailure = await ctx.harnessRuntime.listModels('fake-models')
    expect(afterFailure.models.map(m => m.id)).toEqual(['m-good'])
    expect(afterFailure.error).toBe('discovery timed out')

    abort.abort()
    await ctx.fiber.dispose()
  })

  it('refreshModels publishes a fresh catalog without waiting for the background heartbeat', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('typert', {
      register: () => () => {},
      registerMethod: () => () => {},
      registerService: () => () => {},
    } as never)

    let calls = 0
    const driver = makeFakeDriver({
      id: 'fake-refresh',
      displayName: 'Fake Refresh',
      models: async () => {
        calls += 1
        const id = calls === 1 ? 'm-old' : 'm-new'
        return {
          models: [{ id, name: id, default: true }],
          default: { model: id },
        }
      },
      eventsPerTurn: async function* () {},
    })
    await ctx.plugin(HarnessRuntimeService, { drivers: [driver.driver] })

    const refreshed = await ctx.harnessRuntime.refreshModels('fake-refresh')
    expect(calls).toBe(2)
    expect(refreshed.models.map(m => m.id)).toEqual(['m-new'])
    expect((await ctx.harnessRuntime.listModels('fake-refresh')).models.map(m => m.id)).toEqual(['m-new'])

    await ctx.fiber.dispose()
  })
})

it.each(['codex', 'claude-code', 'antigravity'])('resumes imported %s history without sending old messages', async (id) => {
  const ctx = new Context()
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    const fake = makeFakeDriver({
      id,
      eventsPerTurn: async function* (input) {
        yield { type: 'turn/ended', protocolVersion: HARNESS_PROTOCOL_VERSION, time: Date.now(), turnId: input.turnId, reason: 'completed' }
      },
    })
    const factory = new DriverAgentFactory(ctx, fake.driver, new HarnessSessionStore(),
      await ctx.sessionProjections.register(modelSelectionProjectionDefinition),
      await ctx.sessionProjections.register(inboxProjectionDefinition))
    ctx.agents.registerFactory(id, { factory, ownsSession: sessionId => factory.ownsSession(sessionId) })
    const handle = await ctx.agents.create({
      sessionId: brandString<SessionId>('session-import-' + id), factory: id, meta: { cwd: process.cwd() },
    })
    const agent = handle.agent
    if (!(agent instanceof DriverAgent)) return expect.unreachable()
    const events = nativeEvents(id, [{ user: 'first', assistant: 'reply' }], 0)
    expect(agent.importHistory('native-original', 0, events)).toBe(true)
    expect(agent.importHistory('native-original', 0, events)).toBe(false)
    expect(fake.resumed).toHaveLength(0)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(fake.created).toHaveLength(0)
    expect(fake.resumed[0]?.state.driverSessionId).toBe('native-original')
    expect(ctx.agents.turnBoundaryOf(agent.session).lastTurn).toBe(2)
    await handle.dispose()
  } finally {
    await ctx.fiber.dispose()
  }
})

it('mirrors workspace archive and unarchive events into the native driver archive', async () => {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  ctx.provide('typert', {
    register: () => () => {},
    registerMethod: () => () => {},
    registerService: () => () => {},
  } as never)

  const updates: Array<{ state: HarnessSessionState; archived: boolean }> = []
  const archivedDone = Promise.withResolvers<undefined>()
  const fake = makeFakeDriver({
    id: 'codex',
    displayName: 'Codex',
    setArchived: async (state, archived) => {
      updates.push({ state, archived })
      if (archived) archivedDone.resolve(undefined)
    },
    async *eventsPerTurn(input) {
      yield {
        type: 'turn/ended',
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        time: Date.now(),
        turnId: input.turnId,
        reason: 'completed',
      }
    },
  })
  await ctx.plugin(HarnessRuntimeService, { drivers: [fake.driver] })

  const sessionId = brandString<SessionId>('session-native-archive')
  const handle = await ctx.agents.create({
    sessionId,
    factory: 'codex',
    meta: { cwd: process.cwd() },
  })
  handle.agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Create a native thread' }],
    source: { kind: 'user' },
  }))
  await handle.agent.whenIdle()

  await ctx.parallel('workspace/session-archived', { sessionId })
  await archivedDone.promise
  expect(updates).toEqual([
    { state: { driverSessionId: 'native-session-xyz', cwd: process.cwd() }, archived: true },
  ])

  await ctx.parallel('workspace/session-unarchiving', { sessionId })
  expect(updates).toEqual([
    { state: { driverSessionId: 'native-session-xyz', cwd: process.cwd() }, archived: true },
    { state: { driverSessionId: 'native-session-xyz', cwd: process.cwd() }, archived: false },
  ])

  await handle.dispose()
  await ctx.fiber.dispose()
})

it('records turn/end aborted by disposed when a turn fails or stops after lifetime teardown starts', async () => {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  const store = new HarnessSessionStore()
  const modelProjection = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
  const inboxProjection = await ctx.sessionProjections.register(driverInboxProjectionDefinition)
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()

  const fake = makeFakeDriver({
    id: 'fake-teardown',
    eventsPerTurn: async function* (input) {
      yield { type: 'turn/started', protocolVersion: HARNESS_PROTOCOL_VERSION, time: Date.now(), turnId: input.turnId }
      started.resolve(undefined)
      await release.promise
      // Simulate an external adapter reporting an interrupted stop right as the Host is disposing.
      yield { type: 'turn/ended', protocolVersion: HARNESS_PROTOCOL_VERSION, time: Date.now(), turnId: input.turnId, reason: 'interrupted' }
    },
  })

  const factory = new DriverAgentFactory(ctx, fake.driver, store, modelProjection, inboxProjection)
  ctx.agents.registerFactory('fake-teardown', { factory, ownsSession: id => factory.ownsSession(id) })

  const sessionId = brandString<SessionId>('session-teardown-disposed')
  const handle = await ctx.agents.create({
    sessionId,
    factory: 'fake-teardown',
    meta: { cwd: process.cwd() },
  })
  handle.agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Work in progress' }],
    source: { kind: 'user' },
  }))
  await started.promise

  const disposing = handle.dispose()
  release.resolve(undefined)
  await disposing

  const turnEnd = handle.agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
  expect(turnEnd?.data.reason).toEqual({ kind: 'aborted', reason: { kind: 'disposed' } })

  await ctx.fiber.dispose()
})

it('normalizes chunked local file:// links in streamed and committed assistant messages', async () => {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  const store = new HarnessSessionStore()
  const modelProjection = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
  const inboxProjection = await ctx.sessionProjections.register(driverInboxProjectionDefinition)

  const fake = makeFakeDriver({
    id: 'fake-links',
    eventsPerTurn: async function* (input) {
      const chunks = [
        'See [第一镜.png](fi',
        'le:///Users/example/Desktop/第一镜.png) and ',
        '`[code](file:///tmp/ignore.png)`',
      ]
      yield { type: 'turn/started', protocolVersion: HARNESS_PROTOCOL_VERSION, time: Date.now(), turnId: input.turnId }
      for (const delta of chunks) {
        yield {
          type: 'message/delta',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: Date.now(),
          turnId: input.turnId,
          messageId: 'm1',
          block: 'text',
          delta,
        }
      }
      yield { type: 'turn/ended', protocolVersion: HARNESS_PROTOCOL_VERSION, time: Date.now(), turnId: input.turnId, reason: 'completed' }
    },
  })

  const factory = new DriverAgentFactory(ctx, fake.driver, store, modelProjection, inboxProjection)
  ctx.agents.registerFactory('fake-links', { factory, ownsSession: id => factory.ownsSession(id) })

  const streamed: string[] = []
  ctx.on('agent/assistant-stream', ({ frame }) => {
    if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') {
      streamed.push(frame.chunk.text)
    }
  })

  const sessionId = brandString<SessionId>('session-file-links')
  const handle = await ctx.agents.create({
    sessionId,
    factory: 'fake-links',
    meta: { cwd: process.cwd() },
  })
  handle.agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Show frame' }],
    source: { kind: 'user' },
  }))
  await handle.agent.whenIdle()

  const expected = 'See [第一镜.png](</Users/example/Desktop/第一镜.png>) and `[code](file:///tmp/ignore.png)`'
  expect(streamed.join('')).toBe(expected)
  const assistant = handle.agent.session.snapshotEvents().findLast(event => event.type === 'assistant/message')
  expect(assistant?.data.message.content).toEqual([{ type: 'text', text: expected }])

  await handle.dispose()
  await ctx.fiber.dispose()
})
