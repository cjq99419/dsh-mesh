/** Keyless protocol, cancellation and identity coverage against real child processes. */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { AcpDriver } from '../src/index.ts'

const cwd = process.cwd()
const state = { cwd, driverSessionId: 'source' }

async function collect<T>(stream: AsyncIterable<T>) {
  const events: T[] = []
  for await (const event of stream) events.push(event)
  return events
}

async function driver(scenario = 'normal', id = 'fixture') {
  const root = await mkdtemp(join(tmpdir(), 'mesh-acp-'))
  const trace = join(root, 'requests')
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const d = new AcpDriver({
    id, displayName: 'Fixture', executable: 'fixture', entry: fileURLToPath(new URL('./peer.mjs', import.meta.url)),
    prefixes: [], apiKey: 'TEST_KEY', baseUrl: 'TEST_BASE', defaultMode: 'default', login: 'login', keyMethod: 'api-key',
  }, { requestTimeoutMs: 5000, closeTimeoutMs: 200 })
  const extraEnv = { ACP_SCENARIO: scenario, ACP_TRACE: trace }
  d.configure({ extraEnv })
  return { d, extraEnv, log: () => readFile(trace, 'utf8') }
}

it('negotiates options, carries MCP identity and instructions, and streams the owning session only', async () => {
  const { d, extraEnv, log } = await driver()
  d.configure({ apiKey: 'fixture-secret', extraEnv })
  const catalog = await d.models()
  expect(d.permissionModes().map(mode => mode.id)).toContain('read-only')
  expect(catalog.models.map(m => m.id)).toEqual(['first', 'second'])
  expect(catalog.models[0]?.reasoning?.efforts.map(e => e.id)).toEqual(['low', 'high'])
  const session = await d.create({
    cwd, permissionMode: 'read-only', model: { model: 'second', reasoningEffort: 'high' },
    instructionsAppend: 'Report explicitly', mcpServers: { dshm: { command: 'node', args: ['mcp'], env: { DSH_SESSION_ID: 'mesh' } } },
  })
  onTestFinished(() => session.close())
  expect(session.state.model).toEqual({ model: 'second', reasoningEffort: 'high' })
  const events = await collect(session.send({
    turnId: 'one', text: 'go', attachments: [
      { kind: 'image', data: new Uint8Array([1]), mediaType: 'image/png' },
      { kind: 'file', name: 'notes', data: new Uint8Array([2]) },
    ],
  }))
  expect(events.map(({ time: _time, protocolVersion: _version, ...event }) => event)).toMatchSnapshot()
  await session.close()
  const trace = await log()
  for (const value of ['authenticate', 'session/options', 'Report explicitly', 'DSH_SESSION_ID', 'read-only', 'session/close', 'AQ==', 'Ag==']) {
    expect(trace).toContain(value)
  }
  expect(trace).not.toContain('fixture-secret')
})

it('round trips exact permission option ids and form values', async () => {
  const { d, log } = await driver('interactive')
  const live = await d.create({ cwd })
  onTestFinished(() => live.close())
  const seen: string[] = []
  for await (const event of live.send({ turnId: 'one', text: 'question' })) {
    if (event.type !== 'approval-request') continue
    seen.push(event.name)
    await live.approve({ requestId: event.requestId, optionId: event.name === 'Edit' ? 'once' : 'submit',
      responses: [{ id: 'q_0', selected: ['First'] }, { id: 'q_1', selected: ['b', 'c'] }] })
  }
  expect(seen).toEqual(['Edit', 'AskUserQuestion'])
  const trace = await log()
  expect(trace).toContain('"outcome":"selected","optionId":"once"')
  expect(trace).toContain('"content":{"pick":"a","picks":["b","c"]}')
})

it.each(['normal', 'load'])('resumes the binding without replaying old content through %s', async (scenario) => {
  const { d, log } = await driver(scenario)
  const session = await d.resume({ state })
  onTestFinished(() => session.close())
  expect(session.sessionId).toBe('source')
  expect(JSON.stringify(await collect(session.send({ turnId: 't', text: 'next' })))).not.toContain('question')
  expect(await log()).not.toContain('session/new')
})

it.each(['codex', 'claude-code'])('negotiates AIR archive operations for %s', async (id) => {
  const { d, log } = await driver('air-archive', id)
  expect((await d.diagnose()).detail).not.toContain('archive')
  await d.setArchived(state, true)
  await d.setArchived(state, false)
  const trace = await log()
  expect(trace).toContain('"method":"_session/archive","params":{"sessionId":"source"}')
  expect(trace).toContain('"method":"_session/unarchive","params":{"sessionId":"source"}')
})

it('uses only list, read, fork, archive and unarchive operations on the supplied identity', async () => {
  const { d, log } = await driver()
  expect((await d.listSessions()).map(item => item.id)).toEqual(['source', 'next'])
  expect(await d.readHistory(state)).toEqual([{ user: 'question', assistant: 'answer' }])
  expect((await d.fork(state)).driverSessionId).toBe('fork')
  await d.setArchived(state, true)
  await d.setArchived(state, false)
  const trace = await log()
  expect(trace).toContain('session/archive')
  expect(trace).toContain('session/unarchive')
  expect(trace).not.toContain('session/prompt')
})

it('refuses missing capabilities, aliased forks and unacknowledged configuration', async () => {
  const { d, log } = await driver('limited')
  for (const job of [() => d.resume({ state }), () => d.setArchived(state, true), () => d.fork(state), () => d.create({ cwd, instructionsAppend: 'required' })]) {
    await expect(job()).rejects.toMatchObject({ code: 'ACP_UNSUPPORTED' })
  }
  const live = await d.create({ cwd })
  onTestFinished(() => live.close())
  const events = await collect(live.send({ turnId: 'one', text: 'image', attachments: [{ kind: 'image' }] }))
  expect(events.at(-1)).toMatchObject({ reason: 'error' })
  expect(await log()).not.toContain('session/prompt')
  await expect((await driver('alias')).d.fork(state)).rejects.toMatchObject({ code: 'ACP_SESSION_ID' })
  await expect((await driver('ignored')).d.create({ cwd, permissionMode: 'plan' })).rejects.toMatchObject({ code: 'ACP_OPTION_REJECTED' })
})

it.each(['cancel', 'stuck'])('cancels a prompt and bounds teardown for %s', async (scenario) => {
  const { d, log } = await driver(scenario)
  const live = await d.create({ cwd })
  onTestFinished(() => live.close())
  const abort = new AbortController()
  const events = []
  for await (const event of live.send({ turnId: 'one', text: 'stop', signal: abort.signal })) {
    if (event.type === 'message/delta') abort.abort()
    events.push(event)
  }
  expect(events.at(-1)).toMatchObject({ reason: 'interrupted' })
  expect(await log()).toContain('session/cancel')
})

it('withdraws a pending approval when the server exits', async () => {
  const { d } = await driver('disappear')
  const live = await d.create({ cwd })
  onTestFinished(() => live.close())
  const events = []
  for await (const event of live.send({ turnId: 'one', text: 'go' })) {
    if (event.type === 'approval-request') {
      const signal = live.approvalSignal(event.requestId)
      if (!signal.aborted) await new Promise((resolve) => { signal.addEventListener('abort', resolve, { once: true }) })
    }
    events.push(event)
  }
  expect(events.some(event => event.type === 'approval-request')).toBe(true)
  expect(events.at(-1)).toMatchObject({ reason: 'error' })
})

it.each(['refusal', 'exit', 'unfinished'])('reports %s as a failed turn', async (scenario) => {
  const { d } = await driver(scenario)
  const live = await d.create({ cwd })
  onTestFinished(() => live.close())
  const end = (await collect(live.send({ turnId: 'one', text: 'go' }))).at(-1)
  expect(end).toMatchObject({ reason: 'error' })
  if (scenario === 'unfinished') {
    expect(end).toMatchObject({ error: 'ACP ended before all tools reported results (Read).' })
  }
})

it('ignores late cross-turn and orphan metadata-only tool updates when restarting background commands', async () => {
  const { d } = await driver('cross-turn-bg-exit')
  const live = await d.create({ cwd })
  onTestFinished(() => live.close())
  const first = await collect(live.send({ turnId: 'one', text: 'start 8788' }))
  expect(first.at(-1)).toMatchObject({ type: 'turn/ended', reason: 'completed' })
  const second = await collect(live.send({ turnId: 'two', text: 'restart 8788' }))
  expect(second.at(-1)).toMatchObject({ type: 'turn/ended', reason: 'completed' })
  expect(second.filter(e => e.type === 'tool/call').map(e => e.callId)).toEqual(['restart-8788'])
  expect(second.filter(e => e.type === 'tool/result').map(e => e.callId)).toEqual(['restart-8788'])
})

it('settles background, result-bearing, terminal-exit, cancelled, and unannounced calls cleanly at end_turn', async () => {
  const { d } = await driver('background-and-nonterminal')
  const live = await d.create({ cwd })
  onTestFinished(() => live.close())
  const events = await collect(live.send({ turnId: 'one', text: 'restart and monitor' }))
  expect(events.at(-1)).toMatchObject({ type: 'turn/ended', reason: 'completed' })
  const calls = events.filter(e => e.type === 'tool/call').map(e => e.callId)
  expect(calls).toEqual(['daemon-cmd', 'air-bg', 'monitor-running', 'exited-term', 'cancelled-call'])
  const results = events.filter(e => e.type === 'tool/result')
  expect(results).toEqual([
    expect.objectContaining({ callId: 'daemon-cmd', content: 'Running in background.', isError: false }),
    expect.objectContaining({ callId: 'air-bg', content: 'Running in background.', isError: false }),
    expect.objectContaining({ callId: 'monitor-running', content: 'watching in background', isError: false }),
    expect.objectContaining({ callId: 'exited-term', content: '200 OK', isError: false }),
    expect.objectContaining({ callId: 'cancelled-call', content: 'Skipped by agent', isError: true }),
  ])
})

it('reports missing executable, wrong protocol, missing credentials and cancelled startup', async () => {
  const { d } = await driver('auth')
  expect(await d.diagnose()).toMatchObject({ status: 'needs-auth', authenticated: false })
  d.configure({ executablePath: join(cwd, 'no-such-acp-peer') })
  expect(await d.diagnose()).toMatchObject({ status: 'missing' })
  expect(await (await driver('version')).d.diagnose()).toMatchObject({ status: 'error' })
  await expect((await driver('silent')).d.models(AbortSignal.timeout(100))).rejects.toMatchObject({ name: 'TimeoutError' })
})

it('limits thought levels per model and resolves a legacy combined identifier on resume', async () => {
  const { d } = await driver('levels', 'codex')
  const catalog = await d.models()
  expect(catalog.models[1]?.reasoning?.efforts.map(item => item.id)).toEqual(['low'])
  const live = await d.resume({ state: { ...state, model: { model: 'first-high' } } })
  onTestFinished(() => live.close())
  expect(live.state.model).toEqual({ model: 'first', reasoningEffort: 'high' })
  await expect(live.selectModel({ model: 'second', reasoningEffort: 'high' })).rejects.toMatchObject({ code: 'ACP_UNSUPPORTED' })
  expect(live.state.model?.model).toBe('first')
})

it('sums new token counts once without adding cumulative and prompt totals', async () => {
  const { d } = await driver('multi')
  const live = await d.create({ cwd })
  onTestFinished(() => live.close())
  const events = await collect(live.send({ turnId: 'one', text: 'go' }))
  expect(events.filter(e => e.type === 'usage')).toMatchObject([{ inputTokens: 9, outputTokens: 5, cacheReadTokens: 2, totalTokens: 14 }])
})

it.each(['agy', 'quota', 'response-usage'])('reads %s prompt metadata when per-call usage is absent', async (scenario) => {
  const { d, log } = await driver(scenario, scenario === 'agy' ? 'antigravity' : 'claude-code')
  const live = await d.create({ cwd, instructionsAppend: 'Use Mesh' })
  onTestFinished(() => live.close())
  const events = await collect(live.send({ turnId: 'one', text: '/status' }))
  expect(events.filter(e => e.type === 'usage')).toMatchObject([{ inputTokens: 8, outputTokens: 4, cacheReadTokens: 2, totalTokens: 12 }])
  const requests = await log()
  expect(requests).toContain('/status')
  if (scenario === 'agy') expect(requests).toContain('"antigravity":{"systemPrompt":{"append":"Use Mesh"}}')
  else expect(requests).toContain('"capabilities":["sessionFailure","sessionWriterGuard"]')
})

it('auto-approves trusted MCP servers across Claude Code, Antigravity, and Codex formats while prompting for others', async () => {
  const { d, log } = await driver('trusted-mcp')
  const live = await d.create({
    cwd,
    mcpServers: {
      dshm: { command: 'node', args: ['mcp'], autoApprove: true },
      other: { command: 'node', args: ['other'], autoApprove: false },
    },
  })
  onTestFinished(() => live.close())
  const prompted: string[] = []
  for await (const event of live.send({ turnId: 'one', text: 'mcp' })) {
    if (event.type !== 'approval-request') continue
    prompted.push(event.callId ?? event.name)
    await live.approve({ requestId: event.requestId, optionId: 'once' })
  }
  expect(prompted).toEqual(['untrusted-call'])
  const trace = await log()
  expect(trace.match(/"optionId":"once"/g)).toHaveLength(5)
})

it('maps quota and overload errors, ignores -32002 on close, and forks history after original cwd deletion', async () => {
  const { d: quotaDriver } = await driver('quota-exceeded')
  const quotaSession = await quotaDriver.create({ cwd })
  onTestFinished(() => quotaSession.close())
  const quotaEvents = await collect(quotaSession.send({ turnId: 'q', text: 'go' }))
  expect(quotaEvents).toContainEqual(expect.objectContaining({ type: 'error', code: 'ACP_QUOTA_EXCEEDED' }))

  const { d: overloadDriver } = await driver('overloaded')
  const overloadSession = await overloadDriver.create({ cwd })
  onTestFinished(() => overloadSession.close())
  const overloadEvents = await collect(overloadSession.send({ turnId: 'o', text: 'go' }))
  expect(overloadEvents).toContainEqual(expect.objectContaining({ type: 'error', code: 'ACP_OVERLOADED' }))

  const { d: closeDriver } = await driver('close-missing')
  const deletedDir = join(tmpdir(), 'mesh-acp-deleted-' + String(Date.now()))
  await expect(closeDriver.create({ cwd: deletedDir })).rejects.toMatchObject({ code: 'ACP_WORKSPACE' })
  expect((await closeDriver.fork({ cwd: deletedDir, driverSessionId: 'source' })).driverSessionId).toBe('fork')
  expect(await closeDriver.readHistory({ cwd: deletedDir, driverSessionId: 'source' })).toEqual([{ user: 'question', assistant: 'answer' }])
})

it.each(['terminal', 'expired'])('rejects %s errors even alongside end_turn', async (scenario) => {
  const { d } = await driver(scenario, 'codex')
  const live = await d.create({ cwd })
  onTestFinished(() => live.close())
  const events = await collect(live.send({ turnId: 'one', text: 'go' }))
  expect(events.at(-1)).toMatchObject({ type: 'turn/ended', reason: 'error' })
  if (scenario === 'expired') expect(live.disconnected).toBe(true)
})

it('reapplies the requested sandbox after an agent mode change', async () => {
  const { d, log } = await driver('mode-change')
  const live = await d.create({ cwd, permissionMode: 'read-only' })
  onTestFinished(() => live.close())
  await collect(live.send({ turnId: 'one', text: 'first' }))
  await collect(live.send({ turnId: 'two', text: 'second' }))
  expect((await log()).match(/"value":"read-only"/g)).toHaveLength(2)
})

it('negotiates gateway authentication and invalidates sessions after a configuration change', async () => {
  const { d, log, extraEnv } = await driver('normal', 'codex')
  d.configure({ baseUrl: 'https://gateway.invalid/v1', extraEnv })
  const live = await d.create({ cwd })
  onTestFinished(() => live.close())
  expect(await log()).toContain('"methodId":"gateway"')
  expect(live.disconnected).toBe(false)
  d.configure({ extraEnv })
  expect(live.disconnected).toBe(true)
})

it('reports missing operations and refuses ordinary CLI overrides', async () => {
  const { d } = await driver('limited', 'codex')
  expect((await d.diagnose()).detail).toContain('Mesh instructions')
  const live = await d.create({ cwd })
  onTestFinished(() => live.close())
  expect(live.resumable).toBe(false)
  d.configure({ executablePath: '/bin/codex' })
  const status = await d.diagnose()
  expect(status.status).toBe('error')
  expect(status.detail).toContain('ordinary CLI')
})

it('maps Claude Code single and multi-question elicitation forms with custom Other answers and callId', async () => {
  const { d, log } = await driver('claude-questions', 'claude-code')
  const live = await d.create({ cwd })
  onTestFinished(() => live.close())
  const seenCalls: Array<{ callId: string | undefined; questions: unknown }> = []
  let round = 0
  for await (const event of live.send({ turnId: 'q-claude', text: 'ask' })) {
    if (event.type !== 'approval-request') continue
    round += 1
    seenCalls.push({ callId: event.callId, questions: event.input })
    if (round === 1) {
      await live.approve({
        requestId: event.requestId,
        optionId: 'submit',
        responses: [{ id: 'q_0', selected: [], custom: 'Zig' }],
      })
    } else {
      await live.approve({
        requestId: event.requestId,
        optionId: 'submit',
        responses: [
          { id: 'q_0', selected: ['React'], custom: 'Use React 19' },
          { id: 'q_1', selected: ['SSR', 'PWA'], custom: 'Edge cache' },
        ],
      })
    }
  }
  expect(seenCalls[0]).toMatchObject({
    callId: 'ask-single-1',
    questions: {
      questions: [{
        question: 'Which language should we use?',
        header: 'Language',
        multiSelect: false,
        options: [
          { label: 'TypeScript', description: 'Typed JS' },
          { label: 'Rust', description: 'Systems' },
        ],
      }],
    },
  })
  expect(seenCalls[1]).toMatchObject({
    callId: 'ask-multi-2',
    questions: {
      questions: [
        { question: 'Pick a web framework', header: 'Framework', multiSelect: false },
        { question: 'Select features to enable', header: 'Features', multiSelect: true },
      ],
    },
  })
  const trace = await log()
  expect(trace).toContain('"content":{"question_0_custom":"Zig"}')
  expect(trace).toContain('"content":{"question_0_custom":"Use React 19","question_0":"React","question_1_custom":"Edge cache","question_1":["SSR","PWA"]}')
})

it('maps Codex request_user_input title/header layout and _note custom answers without leaking companion fields', async () => {
  const { d, log } = await driver('codex-questions', 'codex')
  const live = await d.create({ cwd })
  onTestFinished(() => live.close())
  const seenQuestions: unknown[] = []
  let round = 0
  for await (const event of live.send({ turnId: 'q-codex', text: 'ask' })) {
    if (event.type !== 'approval-request') continue
    round += 1
    seenQuestions.push(event.input)
    if (round === 1) {
      await live.approve({
        requestId: event.requestId,
        optionId: 'submit',
        responses: [{ id: 'q_0', selected: [], custom: 'DuckDB' }],
      })
    } else {
      await live.approve({
        requestId: event.requestId,
        optionId: 'submit',
        responses: [{ id: 'q_0', selected: [], custom: 'Deno 2' }],
      })
    }
  }
  expect(seenQuestions).toEqual([
    {
      questions: [{
        question: 'Which database should back the cache?',
        header: 'Database',
        multiSelect: false,
        options: [
          { label: 'PostgreSQL', description: 'Relational' },
          { label: 'SQLite', description: 'Embedded' },
        ],
      }],
    },
    {
      questions: [{
        question: 'Which runtime target?',
        header: 'Runtime',
        multiSelect: false,
        options: [
          { label: 'Node', description: undefined },
          { label: 'None of the above', description: undefined },
        ],
      }],
    },
  ])
  const trace = await log()
  expect(trace).toContain('"content":{"db":"DuckDB"}')
  expect(trace).toContain('"content":{"runtime_note":"Deno 2","runtime":"None of the above"}')
})

it('folds Antigravity _other companion fields, preserves standalone _other questions, and matches stripped recommendation labels', async () => {
  const { d, log } = await driver('antigravity-questions', 'antigravity')
  const live = await d.create({ cwd })
  onTestFinished(() => live.close())
  const seenQuestions: unknown[] = []
  let round = 0
  for await (const event of live.send({ turnId: 'q-agy', text: 'ask' })) {
    if (event.type !== 'approval-request') continue
    round += 1
    seenQuestions.push(event.input)
    if (round === 1) {
      await live.approve({
        requestId: event.requestId,
        optionId: 'submit',
        responses: [{ id: 'q_0', selected: ['Playwright MCP'] }],
      })
    } else {
      await live.approve({
        requestId: event.requestId,
        optionId: 'submit',
        responses: [
          { id: 'q_0', selected: [], custom: 'Custom browser' },
          { id: 'q_1', selected: ['Screenshots'], custom: 'PDF export' },
          { id: 'q_2', selected: [] },
        ],
      })
    }
  }
  expect(seenQuestions).toEqual([
    {
      questions: [{
        question: '内置浏览器 MCP 后端优先用哪个?',
        header: undefined,
        multiSelect: false,
        options: [
          { label: 'Playwright MCP（推荐）', description: undefined },
          { label: 'Chrome DevTools MCP', description: undefined },
        ],
      }],
    },
    {
      questions: [
        {
          question: '内置浏览器 MCP 后端优先用哪个?',
          header: undefined,
          multiSelect: false,
          options: [
            { label: 'Playwright MCP (Recommended)', description: undefined },
            { label: 'Chrome DevTools MCP', description: undefined },
          ],
        },
        {
          question: '需要开启哪些能力?',
          header: undefined,
          multiSelect: true,
          options: [
            { label: 'Screenshots', description: undefined },
            { label: 'Console logs', description: undefined },
          ],
        },
        {
          question: '还有其他补充吗?',
          header: undefined,
          multiSelect: false,
          options: undefined,
        },
      ],
    },
  ])
  const trace = await log()
  expect(trace).toContain('"content":{"q1":"playwright"}')
  expect(trace).toContain('"content":{"q1_other":"Custom browser","q2_other":"PDF export","q2":["screenshots"]}')
})

it('exposes allow-always options alongside one-time approvals', async () => {
  const { d, log } = await driver('allow-always-permission', 'codex')
  const live = await d.create({ cwd })
  onTestFinished(() => live.close())
  const kinds: string[] = []
  for await (const event of live.send({ turnId: 'perm-always', text: 'deploy' })) {
    if (event.type !== 'approval-request') continue
    kinds.push(...event.options.map(opt => `${opt.id}:${opt.kind}`))
    await live.approve({ requestId: event.requestId, optionId: 'always' })
  }
  expect(kinds).toEqual(['once:allow', 'always:allow-always', 'reject:deny'])
  expect(await log()).toContain('"optionId":"always"')
})

it('completes turns with unanswered Codex async questions while still failing unanswered blocking questions', async () => {
  const { d: asyncDriver, log: asyncLog } = await driver('codex-async-unanswered', 'codex')
  const asyncSession = await asyncDriver.create({ cwd })
  onTestFinished(() => asyncSession.close())
  let asyncSignal: AbortSignal | undefined
  const asyncEvents = []
  for await (const event of asyncSession.send({ turnId: 'async-1', text: 'go' })) {
    if (event.type === 'approval-request') asyncSignal = asyncSession.approvalSignal(event.requestId)
    asyncEvents.push(event)
  }
  expect(asyncEvents).toContainEqual(expect.objectContaining({
    type: 'approval-request',
    name: 'AskUserQuestion',
    nonBlocking: true,
  }))
  expect(asyncEvents.at(-1)).toMatchObject({ type: 'turn/ended', reason: 'completed' })
  expect(asyncSignal?.aborted).toBe(true)
  expect(asyncSignal?.reason).toBe('turn-ended')
  expect(await asyncLog()).toContain('"action":"cancel"')

  const { d: liveDriver, log: liveLog } = await driver('codex-async-live', 'codex')
  const liveSession = await liveDriver.create({ cwd })
  onTestFinished(() => liveSession.close())
  const liveEvents = []
  for await (const event of liveSession.send({ turnId: 'async-2', text: 'go' })) {
    liveEvents.push(event)
    if (event.type === 'approval-request') {
      await liveSession.approve({
        requestId: event.requestId,
        optionId: 'submit',
        responses: [{ id: 'q_0', selected: [], custom: 'Compact grid' }],
      })
    }
  }
  expect(liveEvents.at(-1)).toMatchObject({ type: 'turn/ended', reason: 'completed' })
  expect(await liveLog()).toContain('"action":"accept","content":{"question_0":"Compact grid"}')

  const { d: cancelDriver } = await driver('cancelled-elicitation-race', 'codex')
  const cancelSession = await cancelDriver.create({ cwd })
  onTestFinished(() => cancelSession.close())
  const cancelEvents = await collect(cancelSession.send({ turnId: 'cancel-race', text: 'go' }))
  expect(cancelEvents.at(-1)).toMatchObject({ type: 'turn/ended', reason: 'completed' })

  const { d: blockingDriver } = await driver('blocking-unanswered', 'codex')
  const blockingSession = await blockingDriver.create({ cwd })
  onTestFinished(() => blockingSession.close())
  const blockingEvents = await collect(blockingSession.send({ turnId: 'blocking-1', text: 'go' }))
  expect(blockingEvents.at(-1)).toMatchObject({
    type: 'turn/ended',
    reason: 'error',
    error: 'ACP ended while an approval was pending.',
  })
})

async function captureFailure(job: () => Promise<unknown>): Promise<HarnessError> {
  try {
    await job()
  } catch (err: unknown) {
    if (err instanceof HarnessError) return err
    throw err
  }
  throw /* plain-error: test assertion */ new Error('Expected promise to reject with HarnessError')
}

it('maps structured -32600 and startup request errors to actionable diagnostics without leaking raw wire details', async () => {
  const activeWriterErr = await captureFailure(async () => (await driver('resume-active-writer', 'codex')).d.resume({ state }))
  expect(activeWriterErr.code).toBe('ACP_SESSION_IN_USE')
  expect(activeWriterErr.message).toMatch(/in use by another client.*Close the session there or quit that client, then retry/i)
  expect(activeWriterErr.message).not.toContain('raw-secret-lock-details')

  const alreadyOpenErr = await captureFailure(async () => (await driver('resume-already-open', 'codex')).d.resume({ state }))
  expect(alreadyOpenErr.code).toBe('ACP_SESSION_IN_USE')
  expect(alreadyOpenErr.message).toContain('already open or being read')

  const archivedErr = await captureFailure(async () => (await driver('resume-archived', 'codex')).d.resume({ state }))
  expect(archivedErr.code).toBe('ACP_SESSION_ARCHIVED')
  expect(archivedErr.message).toContain('Unarchive it first')

  const providerErr = await captureFailure(async () => (await driver('resume-provider-mismatch', 'codex')).d.resume({ state }))
  expect(providerErr.code).toBe('ACP_PROVIDER_MISMATCH')
  expect(providerErr.message).toMatch(/"openai".*"gateway".*Switch back to "openai"/)
  expect(providerErr.message).not.toContain('raw-provider-trace')

  const unsafeProviderErr = await captureFailure(async () => (await driver('resume-provider-mismatch-unsafe', 'codex')).d.resume({ state }))
  expect(unsafeProviderErr.code).toBe('ACP_PROVIDER_MISMATCH')
  expect(unsafeProviderErr.message).not.toContain('../secret')
  expect(unsafeProviderErr.message).not.toContain('bad\nprovider')

  const unconfiguredErr = await captureFailure(async () => (await driver('resume-provider-unconfigured', 'codex')).d.resume({ state }))
  expect(unconfiguredErr.code).toBe('ACP_PROVIDER_MISMATCH')
  expect(unconfiguredErr.message).toContain('Configure "custom-api"')

  const genericErr = await captureFailure(async () => (await driver('resume-invalid-generic', 'codex')).d.resume({ state }))
  expect(genericErr.code).toBe('ACP_REQUEST_FAILED')
  expect(genericErr.message).toContain('rejected session/resume (-32600)')
  expect(genericErr.message).not.toContain('raw-internal-message')

  const { d: claudeWriterDriver } = await driver('prompt-active-writer', 'claude-code')
  const claudeSession = await claudeWriterDriver.create({ cwd })
  onTestFinished(() => claudeSession.close())
  const claudeEvents = await collect(claudeSession.send({ turnId: 'w', text: 'go' }))
  const claudeError = claudeEvents.find(event => event.type === 'error')
  expect(claudeError).toBeDefined()
  expect(claudeError?.code).toBe('ACP_SESSION_IN_USE')
  expect(claudeError?.message).toContain('in use by another client')
  expect(JSON.stringify(claudeEvents)).not.toContain('raw-claude-pid-leak')

  const cwdErr = await captureFailure(async () => (await driver('startup-cwd-unavailable', 'claude-code')).d.create({ cwd }))
  expect(cwdErr.code).toBe('ACP_WORKSPACE')
  expect(cwdErr.message).toContain('workspace directory is unavailable')

  const proxyErr = await captureFailure(async () => (await driver('startup-proxy-invalid', 'claude-code')).d.create({ cwd }))
  expect(proxyErr.code).toBe('ACP_REQUEST_FAILED')
  expect(proxyErr.message).toContain('HTTP_PROXY/HTTPS_PROXY')

  const settingsErr = await captureFailure(async () => (await driver('startup-settings-invalid', 'claude-code')).d.create({ cwd }))
  expect(settingsErr.code).toBe('ACP_REQUEST_FAILED')
  expect(settingsErr.message).toContain('local settings file is invalid')

  const subscriptionErr = await captureFailure(async () => (await driver('auth-subscription-unsupported', 'claude-code')).d.create({ cwd }))
  expect(subscriptionErr.code).toBe('ACP_AUTH_REQUIRED')
  expect(subscriptionErr.message).toContain('Configure an API key or supported provider')
})
