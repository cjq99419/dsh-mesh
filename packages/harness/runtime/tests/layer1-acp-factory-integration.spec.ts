/**
 * Comprehensive Layer 1 integration suite: real ACP drivers (Claude Code, Codex,
 * Antigravity) communicating with a scriptable stdio ACP peer subprocess through
 * DriverAgentFactory, DriverAgent, and HarnessRuntimeService.
 *
 * Covers:
 * 1. Engine identification, environment diagnostics, ordinary-CLI rejection, and config save/reset
 * 2. Model list discovery, per-model reasoning efforts, cache/refresh, pre-turn and mid-session selectModel
 * 3. Permission preset mapping across Claude Code / Codex / Antigravity, dynamic mid-session mode switch,
 *    Antigravity yolo subprocess relaunch, and trusted MCP autoApprove
 * 4. Approval handling (allow-once, deny, danger-full-access allow-always, headless fail-closed)
 * 5. Choice / question card handling (Claude single/multi-question + Other, Codex request_user_input + _note, decline)
 * 6. Session management & resume (cold resume via ownsSession without explicit factory, native fork via createFromData,
 *    switchBlankSession + post-turn refusal, idle subprocess release via closeDriverSession, and turn cancellation)
 */

import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, DEFAULT_AGENT_FACTORY, type AgentFactory } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import AntigravityDriver from '@deepseek-ai/dsh-harness-antigravity'
import ClaudeCodeDriver from '@deepseek-ai/dsh-harness-claude-code'
import CodexDriver from '@deepseek-ai/dsh-harness-codex'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import {
  SessionHandleClosedError,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  SessionReadOnlyError,
  type SessionAccess,
  type SessionHandle,
  type SessionPersistenceCreateOptions,
} from '@deepseek-ai/dsh-session-persistence'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import type { AskUserQuestionAnswer, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { HarnessRuntimeService } from '../src/index.ts'

/** Scriptable stdio ACP v1 peer supporting models, modes, permissions, Claude & Codex choice forms, resume, fork, and cancel. */
const LAYER1_ACP_PEER_SCRIPT = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const tracePath = process.env.ACP_TRACE
const authState = process.env.ACP_AUTH_STATE || 'authenticated'
const argv = process.argv.slice(2)
const log = (entry) => {
  if (tracePath) appendFileSync(tracePath, JSON.stringify({ argv, ...entry }) + '\\n')
}
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
const reply = (id, result) => send({ id, result })

let sessionId = 'native-session-1'
let sessionSeq = 0
let activePromptId = null
let pendingStep = null
let modeWait = null

const air = (payload) => ({ jetbrains: { air: { version: 1, ...payload } } })
const configOptions = [
  {
    type: 'select',
    id: 'model',
    category: 'model',
    name: 'Model',
    currentValue: 'model-alpha',
    options: [
      {
        value: 'model-alpha',
        name: 'Model Alpha',
        description: 'Balanced coding model',
        _meta: air({ reasoningEfforts: { values: ['low', 'medium', 'high'], recommended: 'medium' } }),
      },
      {
        value: 'model-fast',
        name: 'Model Fast',
        description: 'Low-latency model',
        _meta: air({ reasoningEfforts: { values: ['low'], recommended: 'low' } }),
      },
    ],
  },
  {
    type: 'select',
    id: 'thought',
    category: 'thought_level',
    name: 'Reasoning',
    currentValue: 'medium',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  },
  {
    type: 'select',
    id: 'mode',
    category: 'mode',
    name: 'Mode',
    currentValue: 'default',
    options: [
      'default',
      'plan',
      'acceptEdits',
      'bypassPermissions',
      'read-only',
      'workspace-write',
      'agent-full-access',
      'accept-edits',
      'yolo',
    ].map(value => ({ value, name: value })),
  },
]

const update = (payload) => send({ method: 'session/update', params: { sessionId, update: payload } })
const emitText = (text, role = 'agent_message_chunk') =>
  update({ sessionUpdate: role, content: { type: 'text', text } })

log({ event: 'spawn' })

for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line)
  const { id, method, params, result } = msg
  log({ method: method ?? 'response', id, params, result })

  if (method === undefined) {
    if (pendingStep === 'approval-bash') {
      const outcome = result?.outcome
      const approved = outcome?.outcome === 'selected' && (outcome.optionId === 'allow-once' || outcome.optionId === 'allow-always')
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-bash-1',
        status: approved ? 'completed' : 'failed',
        rawOutput: approved ? ('approved-via-' + outcome.optionId) : 'denied-by-user',
      })
      emitText(approved ? ('Executed with ' + outcome.optionId) : 'Command was denied')
      pendingStep = null
      reply(activePromptId, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } })
      continue
    }
    if (pendingStep === 'mcp-check-1') {
      pendingStep = 'mcp-check-2'
      send({
        id: 502,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: {
            toolCallId: 'call-mcp-untrusted',
            name: 'call_mcp_tool',
            title: 'MCP Tool external_ping',
            rawInput: { ServerName: 'untrusted', ToolName: 'external_ping' },
          },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      })
      continue
    }
    if (pendingStep === 'mcp-check-2') {
      pendingStep = null
      emitText('MCP checks complete')
      reply(activePromptId, { stopReason: 'end_turn' })
      continue
    }
    if (pendingStep === 'question-claude' || pendingStep === 'question-codex') {
      pendingStep = null
      emitText('Question answered: ' + JSON.stringify(result))
      reply(activePromptId, { stopReason: 'end_turn' })
      continue
    }
    if (pendingStep === 'question-codex-async-live') {
      pendingStep = null
      emitText(' | Steered answer: ' + JSON.stringify(result))
      reply(activePromptId, { stopReason: 'end_turn' })
      continue
    }
    continue
  }

  switch (method) {
    case 'initialize':
      reply(id, {
        protocolVersion: 1,
        agentInfo: { name: 'layer1-peer', version: '2.4.0' },
        authMethods: [
          { id: 'api-key', name: 'API Key' },
          { id: 'gemini-api-key', name: 'Gemini Key' },
          ...(params?.clientCapabilities?.auth?._meta?.gateway ? [{ id: 'gateway', name: 'Gateway' }] : []),
        ],
        agentCapabilities: {
          loadSession: true,
          auth: { status: {} },
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: {
            options: {},
            close: {},
            list: {},
            fork: {},
            archive: {},
            resume: {},
            systemPrompt: {},
          },
          _meta: { antigravity: { systemPrompt: { append: true }, turnUsage: true } },
        },
        _meta: { sessionRead: { supported: true } },
      })
      break
    case 'auth/status':
      reply(id, { state: authState })
      break
    case 'authenticate':
    case 'session/close':
    case 'session/archive':
    case 'session/unarchive':
      reply(id, {})
      break
    case 'session/options':
      reply(id, { configOptions })
      break
    case 'session/new':
      sessionSeq += 1
      sessionId = 'native-new-' + String(process.pid) + '-' + String(sessionSeq)
      reply(id, { sessionId, configOptions })
      break
    case 'session/resume':
    case 'session/load':
      sessionId = params.sessionId
      reply(id, { sessionId, configOptions })
      break
    case 'session/fork':
      sessionSeq += 1
      reply(id, { sessionId: params.sessionId + '-fork-' + String(sessionSeq) })
      break
    case 'session/list':
      reply(id, { sessions: [{ sessionId: 'native-listed-1', cwd: process.cwd(), title: 'Listed session' }] })
      break
    case '_session/read':
      sessionId = params.sessionId
      emitText('Original prompt', 'user_message_chunk')
      emitText('Original answer', 'agent_message_chunk')
      reply(id, {})
      break
    case 'session/set_config_option': {
      const target = configOptions.find(opt => opt.id === params.configId)
      if (target) target.currentValue = params.value
      reply(id, { configOptions })
      if (modeWait !== null && params.configId === 'mode') {
        modeWait = null
        emitText('Mode changed to ' + params.value)
        const waiting = activePromptId
        activePromptId = null
        reply(waiting, { stopReason: 'end_turn' })
      }
      break
    }
    case 'session/cancel':
      if (activePromptId !== null) {
        const toCancel = activePromptId
        activePromptId = null
        pendingStep = null
        reply(toCancel, { stopReason: 'cancelled' })
      }
      if (id !== undefined) reply(id, {})
      break
    case 'session/prompt': {
      if (authState === 'unauthenticated') {
        send({ id, error: { code: -32000, message: 'Authentication required' } })
        break
      }
      activePromptId = id
      const promptText = (params.prompt || [])
        .map(part => (part.type === 'text' ? part.text : ''))
        .join(' ')

      if (promptText.includes('[WAIT_FOR_CANCEL]')) {
        emitText('Working on long task...')
        break
      }
      if (promptText.includes('[WAIT_FOR_MODE_CHANGE]')) {
        modeWait = 'claude'
        emitText('Waiting for mode change...')
        break
      }
      if (promptText.includes('[WAIT_FOR_PERMISSION_RESTART]')) {
        emitText('Working under the previous permission mode...')
        break
      }
      if (promptText.includes('[NEED_APPROVAL]')) {
        pendingStep = 'approval-bash'
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 'call-bash-1',
          name: 'Bash',
          title: 'Run privileged script',
          rawInput: { command: 'rm -rf ./build-cache' },
          status: 'pending',
        })
        send({
          id: 500,
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: {
              toolCallId: 'call-bash-1',
              name: 'Bash',
              title: 'Run privileged script',
              rawInput: { command: 'rm -rf ./build-cache' },
            },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
          },
        })
        break
      }
      if (promptText.includes('[CHECK_MCP]')) {
        pendingStep = 'mcp-check-1'
        send({
          id: 501,
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: {
              toolCallId: 'call-mcp-trusted',
              title: 'dshm: mesh_status',
              rawInput: {},
              _meta: { claudeCode: { mcpServer: { name: 'dshm' } } },
            },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
          },
        })
        break
      }
      if (promptText.includes('[ASK_CLAUDE_CHOICES]')) {
        pendingStep = 'question-claude'
        send({
          id: 601,
          method: 'elicitation/create',
          params: {
            mode: 'form',
            sessionId,
            toolCallId: 'call-ask-claude-1',
            message: 'Please answer the following questions.',
            requestedSchema: {
              type: 'object',
              properties: {
                question_0: {
                  type: 'string',
                  title: 'Architecture',
                  description: 'Choose the deployment topology',
                  oneOf: [
                    { const: 'Edge', title: 'Edge', description: 'Global edge workers' },
                    { const: 'Regional', title: 'Regional', description: 'Single region cluster' },
                  ],
                },
                question_0_custom: { type: 'string', title: 'Other' },
                question_1: {
                  type: 'array',
                  title: 'Modules',
                  description: 'Select optional modules',
                  items: {
                    anyOf: [
                      { const: 'Metrics', title: 'Metrics' },
                      { const: 'Tracing', title: 'Tracing' },
                    ],
                  },
                },
                question_1_custom: { type: 'string', title: 'Other' },
              },
            },
          },
        })
        break
      }
      if (promptText.includes('[ASK_CODEX_CHOICES]')) {
        pendingStep = 'question-codex'
        send({
          id: 602,
          method: 'elicitation/create',
          params: {
            mode: 'form',
            sessionId,
            message: 'Codex needs your input to continue.',
            _meta: { codex: { tool: 'request_user_input' }, ...air({ customAnswerFields: ['storage_note'] }) },
            requestedSchema: {
              type: 'object',
              required: ['storage'],
              properties: {
                storage: {
                  type: 'string',
                  title: 'Select session storage engine',
                  description: 'Storage',
                  _meta: { codex: { isOther: true, isSecret: false } },
                  oneOf: [
                    { const: 'SQLite', title: 'SQLite', description: 'Local file DB' },
                    { const: 'JSONL', title: 'JSONL', description: 'Append-only log' },
                  ],
                },
                storage_note: {
                  type: 'string',
                  title: 'Additional answer or note',
                  _meta: {
                    codex: { questionId: 'storage', role: 'user_note' },
                    ...air({ customAnswer: { questionId: 'storage', isCustomAnswer: true } }),
                  },
                },
              },
            },
          },
        })
        break
      }

      if (promptText.includes('[ASK_CODEX_ASYNC_UNANSWERED]')) {
        send({
          id: 603,
          method: 'elicitation/create',
          params: {
            mode: 'form',
            sessionId,
            message: 'Where is person #4 in photos 17 and 18?',
            _meta: { codex: { delivery: 'async' } },
            requestedSchema: {
              type: 'object',
              description: 'Codex keeps working while you answer. Your answer continues the conversation.',
              properties: {
                question_0: {
                  type: 'string',
                  title: 'Where is person #4 in photos 17 and 18?',
                  description: '',
                },
              },
            },
          },
        })
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 'call-async-cmd-1',
          name: 'Bash',
          title: 'Run follow-up scan',
          rawInput: { command: 'scan-photos' },
          status: 'pending',
        })
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-async-cmd-1',
          status: 'completed',
          rawOutput: 'scanned 2 photos',
        })
        emitText('Completed first pass while waiting for clarification.')
        reply(id, { stopReason: 'end_turn' })
        break
      }
      if (promptText.includes('[ASK_CODEX_ASYNC_LIVE]')) {
        pendingStep = 'question-codex-async-live'
        send({
          id: 604,
          method: 'elicitation/create',
          params: {
            mode: 'form',
            sessionId,
            message: 'Keep original filenames?',
            _meta: { codex: { delivery: 'async' } },
            requestedSchema: {
              type: 'object',
              properties: {
                question_0: {
                  type: 'string',
                  title: 'Keep original filenames?',
                  description: '',
                },
              },
            },
          },
        })
        emitText('Still streaming before answer')
        break
      }
      if (promptText.includes('Show me the photos first')) {
        emitText('Follow-up received: ' + promptText)
        reply(id, { stopReason: 'end_turn' })
        break
      }

      const activeModel = configOptions.find(o => o.id === 'model')?.currentValue
      const activeEffort = configOptions.find(o => o.id === 'thought')?.currentValue
      const activeMode = configOptions.find(o => o.id === 'mode')?.currentValue
      emitText(\`session=\${sessionId} model=\${activeModel} effort=\${activeEffort} mode=\${activeMode}\`)
      reply(id, {
        stopReason: 'end_turn',
        usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18 },
      })
      break
    }
    default:
      send({ id, error: { code: -32601, message: 'Method not found' } })
  }
}
`

interface StoredRecord {
  header: SessionHeader
  inheritedEventCount: number
  events: SessionEvent[]
  writerOpen: boolean
}

function createInMemorySessionPersistence(ctx: Context) {
  const records = new Map<SessionId, StoredRecord>()
  let revCounter = 0
  const nextRevision = () => SessionPersistenceRevision(`mem-rev-${String(++revCounter)}`)

  ctx.on('session/event', (session, event) => {
    const record = records.get(session.id)
    if (record?.writerOpen && event.seq === record.events.length) {
      record.events.push(event)
    }
  })

  const makeHandle = (record: StoredRecord, access: SessionAccess): SessionHandle => {
    let closed = false
    const ensureOpen = (operation: string) => {
      if (closed) throw new SessionHandleClosedError(record.header.id, operation)
    }
    return {
      id: record.header.id,
      header: record.header,
      inheritedEventCount: record.inheritedEventCount as SessionHandle['inheritedEventCount'],
      access,
      async read(offset = 0, length) {
        ensureOpen('read')
        const end = length === undefined ? undefined : offset + length
        return {
          eventState: 'shared-frozen',
          events: record.events.slice(offset, end),
        }
      },
      async append(batch) {
        ensureOpen('append')
        if (access !== 'write') throw new SessionReadOnlyError(record.header.id, 'append')
        record.events.push(...batch)
      },
      async flush() {
        ensureOpen('flush')
        if (access !== 'write') throw new SessionReadOnlyError(record.header.id, 'flush')
      },
      async close() {
        if (closed) return
        closed = true
        if (access === 'write') record.writerOpen = false
      },
      async [Symbol.asyncDispose]() {
        await this.close()
      },
    }
  }

  return {
    records,
    service: {
      async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
        const inheritedEventCount = options?.inheritedEventCount ?? 0
        const events: SessionEvent[] = []
        if (options?.parentSource !== undefined) {
          const parent = records.get(options.parentSource.sessionId)
          if (!parent) throw new SessionPersistenceNotFoundError(options.parentSource.sessionId)
          events.push(...parent.events.slice(0, options.parentSource.endSeq), ...options.parentSource.continuation)
        }
        const record: StoredRecord = {
          header,
          inheritedEventCount,
          events,
          writerOpen: true,
        }
        records.set(header.id, record)
        return makeHandle(record, 'write')
      },
      async open(id: SessionId, access: SessionAccess): Promise<SessionHandle> {
        const record = records.get(id)
        if (!record) throw new SessionPersistenceNotFoundError(id)
        if (access === 'write') record.writerOpen = true
        return makeHandle(record, access)
      },
      async stat(id: SessionId) {
        const record = records.get(id)
        if (!record) throw new SessionPersistenceNotFoundError(id)
        return {
          header: record.header,
          formatStatus: 'current' as const,
          revision: nextRevision(),
          eventCount: record.events.length,
        }
      },
    },
  }
}

interface TraceEntry {
  argv?: string[]
  event?: string
  method?: string
  id?: number
  params?: Record<string, unknown>
  result?: Record<string, unknown>
}

async function setupLayer1Harness(options?: {
  withStandardFactory?: boolean
  defaultPreset?: string
}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-layer1-acp-'))
  const peerPath = join(dir, 'acp-peer.mjs')
  const tracePath = join(dir, 'trace.jsonl')
  await writeFile(peerPath, LAYER1_ACP_PEER_SCRIPT, 'utf8')
  await chmod(peerPath, 0o755)
  await writeFile(tracePath, '', 'utf8')

  const ctx = new Context()
  const persistence = createInMemorySessionPersistence(ctx)
  ctx.provide('sessionPersistence', persistence.service as never)
  ctx.provide('typert', {
    register: () => () => {},
    registerMethod: () => () => {},
    registerService: () => () => {},
    registerRemote: () => () => {},
  } as never)

  const presetsBySession = new Map<SessionId, string>()
  let defaultPreset = options?.defaultPreset ?? 'workspace-write'
  ctx.provide('permissionPresets', {
    current: (session: Session) => presetsBySession.get(session.id) ?? defaultPreset,
  } as never)

  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)

  if (options?.withStandardFactory) {
    const stubStandardFactory: AgentFactory = {
      start: () => Promise.reject(new Error('standard stub start not expected')),
    }
    ctx.agents.registerFactory(DEFAULT_AGENT_FACTORY, { factory: stubStandardFactory })
  }

  const limits = { requestTimeoutMs: 5000, closeTimeoutMs: 300 }
  const claude = new ClaudeCodeDriver(limits)
  const codex = new CodexDriver(limits)
  const antigravity = new AntigravityDriver(limits)
  const baseDriverConfig = {
    executablePath: peerPath,
    extraEnv: { ACP_TRACE: tracePath },
  }
  claude.configure(baseDriverConfig)
  codex.configure(baseDriverConfig)
  antigravity.configure(baseDriverConfig)

  await ctx.plugin(HarnessRuntimeService, {
    drivers: [claude, codex, antigravity],
  })

  for (const id of ['claude-code', 'codex', 'antigravity'] as const) {
    await ctx.harnessRuntime.saveConfig({
      harness: id,
      ...baseDriverConfig,
    })
  }

  const readTrace = async (): Promise<TraceEntry[]> => {
    const raw = await readFile(tracePath, 'utf8')
    return raw
      .split('\n')
      .filter(line => line.trim() !== '')
      .map(line => JSON.parse(line) as TraceEntry)
  }

  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  return {
    ctx,
    dir,
    peerPath,
    tracePath,
    presetsBySession,
    setDefaultPreset: (preset: string) => { defaultPreset = preset },
    readTrace,
    persistence,
  }
}

function assistantTexts(session: Session): string[] {
  const texts: string[] = []
  for (const event of session.snapshotEvents()) {
    if (event.type !== 'assistant/message') continue
    for (const block of event.data.message.content) {
      if (block.type === 'text') texts.push(block.text)
    }
  }
  return texts
}

describe('Layer 1: ACP drivers <-> DriverAgentFactory <-> HarnessRuntime integration', { timeout: 20_000 }, () => {
  it('identifies all engines, diagnoses ready/missing/unauthenticated/ordinary-CLI states, and saves/resets config', async () => {
    const { ctx, dir, peerPath, tracePath } = await setupLayer1Harness({ withStandardFactory: true })

    const harnesses = await ctx.harnessRuntime.listHarnesses()
    expect(harnesses).toEqual([
      { id: 'standard', name: 'DSH (Standard)', supportsPresets: true },
      { id: 'claude-code', name: 'Claude Code', supportsPresets: false },
      { id: 'codex', name: 'Codex', supportsPresets: false },
      { id: 'antigravity', name: 'Antigravity', supportsPresets: false },
    ])

    const initialStatuses = await ctx.harnessRuntime.checkEnvironments()
    for (const id of ['claude-code', 'codex', 'antigravity']) {
      const row = initialStatuses.find(item => item.id === id)
      expect(row).toMatchObject({
        id,
        status: 'ready',
        authenticated: true,
        version: '2.4.0',
        executablePath: peerPath,
      })
    }

    // Ordinary non-ACP CLI paths (`claude` / `codex`) are rejected loudly during diagnostics.
    const ordinaryClaude = await ctx.harnessRuntime.saveConfig({
      harness: 'claude-code',
      executablePath: join(dir, 'claude'),
    })
    expect(ordinaryClaude.status).toBe('error')
    expect(ordinaryClaude.detail).toContain('ordinary CLI')

    const ordinaryCodex = await ctx.harnessRuntime.saveConfig({
      harness: 'codex',
      executablePath: join(dir, 'codex'),
    })
    expect(ordinaryCodex.status).toBe('error')
    expect(ordinaryCodex.detail).toContain('ordinary CLI')

    // Missing executable path reports `missing`.
    const missingAgy = await ctx.harnessRuntime.saveConfig({
      harness: 'antigravity',
      executablePath: join(dir, 'nonexistent-agy-binary'),
    })
    expect(missingAgy.status).toBe('missing')

    // Unauthenticated ACP peer reports `needs-auth`.
    const unauthCodex = await ctx.harnessRuntime.saveConfig({
      harness: 'codex',
      executablePath: peerPath,
      apiKey: 'sk-test-redacted-4321',
      baseUrl: 'https://gateway.example.invalid/v1',
      extraEnv: { ACP_TRACE: tracePath, ACP_AUTH_STATE: 'unauthenticated' },
    })
    expect(unauthCodex.status).toBe('needs-auth')
    expect(unauthCodex.authenticated).toBe(false)
    expect(unauthCodex.config).toMatchObject({
      executablePath: peerPath,
      hasApiKey: true,
      apiKeyPreview: 'sk-••••4321',
      baseUrl: 'https://gateway.example.invalid/v1',
    })

    // Restoring authenticated peer returns `ready`.
    const restored = await ctx.harnessRuntime.saveConfig({
      harness: 'codex',
      executablePath: peerPath,
      extraEnv: { ACP_TRACE: tracePath },
    })
    expect(restored.status).toBe('ready')
  })

  it('discovers models & reasoning efforts and applies pre-turn and mid-session model selection', async () => {
    const { ctx, dir, readTrace } = await setupLayer1Harness({ withStandardFactory: true })

    const catalog = await ctx.harnessRuntime.refreshModels('codex')
    expect(catalog.defaultModel).toBe('model-alpha')
    expect(catalog.models).toMatchObject([
      {
        id: 'model-alpha',
        name: 'Model Alpha',
        description: 'Balanced coding model',
        reasoning: {
          defaultEffort: 'medium',
          efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }],
        },
      },
      {
        id: 'model-fast',
        name: 'Model Fast',
        description: 'Low-latency model',
        reasoning: {
          defaultEffort: 'low',
          efforts: [{ id: 'low' }],
        },
      },
    ])

    const sessionId = brandString<SessionId>('session-layer1-models')
    const handle = await ctx.agents.create({
      sessionId,
      factory: 'codex',
      meta: { cwd: dir },
    })

    // Reject unknown model or unsupported reasoning effort for a restricted model.
    await expect(ctx.harnessRuntime.selectModel({
      sessionId,
      model: 'no-such-model',
    })).rejects.toMatchObject({ code: 'harness/model' })
    await expect(ctx.harnessRuntime.selectModel({
      sessionId,
      model: 'model-fast',
      reasoningEffort: 'high',
    })).rejects.toMatchObject({ code: 'harness/model' })

    // Standard sessions cannot use external harness selectModel.
    const stdData = await ctx.sessionData.create(brandString<SessionId>('session-std-only'))
    const stdSession = ctx.sessions.prepare(stdData, { mode: 'create' })
    const detachStd = ctx.sessions.enter(stdSession)
    await expect(ctx.harnessRuntime.selectModel({
      sessionId: stdSession.id,
      model: 'model-alpha',
    })).rejects.toMatchObject({ code: 'harness/not-external' })
    detachStd()
    await stdData.close()

    // Select model + reasoning effort before turn 1.
    const selected1 = await ctx.harnessRuntime.selectModel({
      sessionId,
      model: 'model-alpha',
      reasoningEffort: 'high',
    })
    expect(selected1).toEqual({ provider: 'codex', model: 'model-alpha', reasoningEffort: 'high' })

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Turn 1 model check' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()
    expect(assistantTexts(handle.agent.session)[0]).toContain('model=model-alpha effort=high')

    // Switch model + reasoning effort mid-session before turn 2 on the same live ACP session.
    const selected2 = await ctx.harnessRuntime.selectModel({
      sessionId,
      model: 'model-fast',
      reasoningEffort: 'low',
    })
    expect(selected2).toEqual({ provider: 'codex', model: 'model-fast', reasoningEffort: 'low' })

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Turn 2 model check' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    const replies = assistantTexts(handle.agent.session)
    expect(replies[1]).toContain('model=model-fast effort=low')
    // Both turns ran on the exact same underlying native ACP session (no spurious session/new).
    const trace = await readTrace()
    expect(trace.filter(e => e.method === 'session/new')).toHaveLength(1)
    await handle.dispose()
  })

  it('propagates permission presets across Claude Code, Codex, and Antigravity (including yolo relaunch)', async () => {
    const { ctx, dir, presetsBySession, readTrace } = await setupLayer1Harness()

    // 1. Claude Code: read-only -> plan, workspace-write -> acceptEdits, danger-full-access -> bypassPermissions.
    const claudeSessionId = brandString<SessionId>('session-perm-claude')
    presetsBySession.set(claudeSessionId, 'read-only')
    const claudeHandle = await ctx.agents.create({
      sessionId: claudeSessionId,
      factory: 'claude-code',
      meta: { cwd: dir },
    })
    claudeHandle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 't1' }], source: { kind: 'user' } }))
    await claudeHandle.agent.whenIdle()
    presetsBySession.set(claudeSessionId, 'workspace-write')
    claudeHandle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 't2' }], source: { kind: 'user' } }))
    await claudeHandle.agent.whenIdle()
    presetsBySession.set(claudeSessionId, 'danger-full-access')
    claudeHandle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 't3' }], source: { kind: 'user' } }))
    await claudeHandle.agent.whenIdle()
    expect(assistantTexts(claudeHandle.agent.session)).toEqual([
      expect.stringContaining('mode=plan'),
      expect.stringContaining('mode=acceptEdits'),
      expect.stringContaining('mode=bypassPermissions'),
    ])
    await claudeHandle.dispose()

    // 2. Codex: read-only -> read-only, danger-full-access -> agent-full-access.
    const codexSessionId = brandString<SessionId>('session-perm-codex')
    presetsBySession.set(codexSessionId, 'read-only')
    const codexHandle = await ctx.agents.create({
      sessionId: codexSessionId,
      factory: 'codex',
      meta: { cwd: dir },
    })
    codexHandle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 't1' }], source: { kind: 'user' } }))
    await codexHandle.agent.whenIdle()
    presetsBySession.set(codexSessionId, 'danger-full-access')
    codexHandle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 't2' }], source: { kind: 'user' } }))
    await codexHandle.agent.whenIdle()
    expect(assistantTexts(codexHandle.agent.session)).toEqual([
      expect.stringContaining('mode=read-only'),
      expect.stringContaining('mode=agent-full-access'),
    ])
    await codexHandle.dispose()

    // 3. Antigravity: workspace-write -> accept-edits (`acp --sandbox`),
    //    danger-full-access -> yolo (`acp --dangerously-skip-permissions` relaunch).
    const agySessionId = brandString<SessionId>('session-perm-agy')
    presetsBySession.set(agySessionId, 'workspace-write')
    const agyHandle = await ctx.agents.create({
      sessionId: agySessionId,
      factory: 'antigravity',
      meta: { cwd: dir },
    })
    agyHandle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 't1' }], source: { kind: 'user' } }))
    await agyHandle.agent.whenIdle()
    presetsBySession.set(agySessionId, 'danger-full-access')
    agyHandle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 't2' }], source: { kind: 'user' } }))
    await agyHandle.agent.whenIdle()
    expect(assistantTexts(agyHandle.agent.session)).toEqual([
      expect.stringContaining('mode=accept-edits'),
      expect.stringContaining('mode=default'),
    ])
    const agySpawns = (await readTrace()).filter(e => e.event === 'spawn' && e.argv?.includes('acp'))
    expect(agySpawns.some(e => e.argv?.includes('--sandbox'))).toBe(true)
    expect(agySpawns.some(e => e.argv?.includes('--dangerously-skip-permissions'))).toBe(true)
    await agyHandle.dispose()
  })

  it('applies permission changes to running external sessions and restarts Antigravity when its launch sandbox changes', async () => {
    const { ctx, dir, presetsBySession, readTrace } = await setupLayer1Harness()

    // 1. Claude Code applies the new mode to the active turn without spawning a replacement process.
    const claudeSessionId = brandString<SessionId>('session-live-permission-claude')
    presetsBySession.set(claudeSessionId, 'workspace-write')
    const claudeHandle = await ctx.agents.create({
      sessionId: claudeSessionId,
      factory: 'claude-code',
      meta: { cwd: dir },
    })
    claudeHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[WAIT_FOR_MODE_CHANGE]' }],
      source: { kind: 'user' },
    }))
    await vi.waitFor(async () => {
      const trace = await readTrace()
      expect(trace.some(entry => entry.method === 'session/prompt'
        && JSON.stringify(entry.params).includes('WAIT_FOR_MODE_CHANGE'))).toBe(true)
    })
    presetsBySession.set(claudeSessionId, 'danger-full-access')
    claudeHandle.agent.session.append('permission/preset', { preset: 'danger-full-access' })
    claudeHandle.agent.session.append('sandbox/mode', { mode: 'danger-full-access' })
    claudeHandle.agent.session.append('approval/policy', { policy: 'never' })
    await claudeHandle.agent.whenIdle()
    expect(assistantTexts(claudeHandle.agent.session).join('\n')).toContain('Mode changed to bypassPermissions')
    const claudeTrace = await readTrace()
    expect(claudeTrace
      .filter(entry => entry.method === 'session/set_config_option' && entry.params?.configId === 'mode')
      .map(entry => entry.params?.value)).toEqual(['acceptEdits', 'bypassPermissions'])
    expect(claudeHandle.agent.session.snapshotEvents().filter(event => event.type === 'turn/end'))
      .toMatchObject([{ data: { reason: { kind: 'completed' } } }])
    await claudeHandle.dispose()

    // 2. Antigravity cannot change `--sandbox` in place: restart it, then continue the same task.
    const agySessionId = brandString<SessionId>('session-live-permission-agy')
    presetsBySession.set(agySessionId, 'workspace-write')
    const agyHandle = await ctx.agents.create({
      sessionId: agySessionId,
      factory: 'antigravity',
      meta: { cwd: dir },
    })
    agyHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[WAIT_FOR_PERMISSION_RESTART]' }],
      source: { kind: 'user' },
    }))
    await vi.waitFor(async () => {
      const trace = await readTrace()
      expect(trace.some(entry => entry.method === 'session/prompt'
        && JSON.stringify(entry.params).includes('WAIT_FOR_PERMISSION_RESTART'))).toBe(true)
    }, { timeout: 10_000 })
    presetsBySession.set(agySessionId, 'danger-full-access')
    agyHandle.agent.session.append('permission/preset', { preset: 'danger-full-access' })
    agyHandle.agent.session.append('sandbox/mode', { mode: 'danger-full-access' })
    agyHandle.agent.session.append('approval/policy', { policy: 'never' })
    await agyHandle.agent.whenIdle()

    const agyTrace = await readTrace()
    const spawns = agyTrace.filter(entry => entry.event === 'spawn' && entry.argv?.includes('acp'))
    expect(spawns.some(entry => entry.argv?.includes('--sandbox'))).toBe(true)
    expect(spawns.some(entry => entry.argv?.includes('--dangerously-skip-permissions'))).toBe(true)
    const prompts = agyTrace.filter(entry => entry.method === 'session/prompt')
    expect(JSON.stringify(prompts.at(-1)?.params)).toContain('permission preset changed')
    expect(assistantTexts(agyHandle.agent.session).at(-1)).toContain('session=')
    expect(agyHandle.agent.session.snapshotEvents()
      .some(event => event.type === 'user/message' && event.data.source.kind === 'harness-permission-change')).toBe(true)
    expect(agyHandle.agent.session.snapshotEvents()
      .filter(event => event.type === 'turn/end')
      .map(event => event.data.reason.kind)).toEqual(['aborted', 'completed'])
    await agyHandle.dispose()
  })

  it('handles tool approvals across allow-once, deny, danger-full-access allow-always, headless fail-closed, and trusted MCP autoApprove', async () => {
    const { ctx, dir, presetsBySession } = await setupLayer1Harness()

    let nextOutcome: 'allowed-once' | 'rejected' = 'allowed-once'
    const approvalCalls: Array<{ toolName: string; callId: string | undefined; reason: string }> = []

    // 1. Headless fail-closed before `ctx.approval` is mounted: automatically denies without hanging.
    const headlessId = brandString<SessionId>('session-approval-headless')
    const headlessHandle = await ctx.agents.create({
      sessionId: headlessId,
      factory: 'codex',
      meta: { cwd: dir },
    })
    headlessHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[NEED_APPROVAL]' }],
      source: { kind: 'user' },
    }))
    await headlessHandle.agent.whenIdle()
    expect(assistantTexts(headlessHandle.agent.session)[0]).toContain('Command was denied')
    await headlessHandle.dispose()

    // Mount approval service + trusted MCP launch context (`dshm` autoApprove: true, `untrusted` autoApprove: false).
    ctx.provide('approval', {
      request: async (req: { toolName: string; callId?: string; reason: string }) => {
        approvalCalls.push({ toolName: req.toolName, callId: req.callId, reason: req.reason })
        return nextOutcome
      },
    } as never)
    ctx.harnessRuntime.registerSessionContextProvider(() => ({
      mcpServers: {
        dshm: { command: 'node', args: ['mcp'], autoApprove: true },
        untrusted: { command: 'node', args: ['other'], autoApprove: false },
      },
    }))

    const sessionId = brandString<SessionId>('session-approval-interactive')
    const handle = await ctx.agents.create({
      sessionId,
      factory: 'claude-code',
      meta: { cwd: dir },
    })

    // 2. Interactive Allow once.
    nextOutcome = 'allowed-once'
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[NEED_APPROVAL]' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()
    expect(approvalCalls).toHaveLength(1)
    expect(approvalCalls[0]).toMatchObject({
      toolName: 'Bash',
      callId: 'call-bash-1',
    })
    expect(approvalCalls[0]?.reason).toContain('Command: rm -rf ./build-cache')
    expect(assistantTexts(handle.agent.session)[0]).toContain('Executed with allow-once')

    // 3. Interactive Reject.
    nextOutcome = 'rejected'
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[NEED_APPROVAL]' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()
    expect(approvalCalls).toHaveLength(2)
    expect(assistantTexts(handle.agent.session)[1]).toContain('Command was denied')

    // 4. `danger-full-access` preset bypasses `ctx.approval` and selects `allow-always`.
    presetsBySession.set(sessionId, 'danger-full-access')
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[NEED_APPROVAL]' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()
    expect(approvalCalls).toHaveLength(2)
    expect(assistantTexts(handle.agent.session)[2]).toContain('Executed with allow-always')

    // 5. Trusted MCP (`dshm`) auto-approves silently; untrusted MCP prompts `ctx.approval`.
    presetsBySession.set(sessionId, 'workspace-write')
    nextOutcome = 'allowed-once'
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[CHECK_MCP]' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()
    expect(approvalCalls).toHaveLength(3)
    expect(approvalCalls[2]?.callId).toBe('call-mcp-untrusted')
    expect(assistantTexts(handle.agent.session)[3]).toContain('MCP checks complete')

    await handle.dispose()
  })

  it('bridges Claude Code and Codex choice/question cards through ctx.userQuestions (single, multi, custom Other, and decline)', async () => {
    const { ctx, dir } = await setupLayer1Harness()

    const receivedBatches: Array<readonly AskUserQuestionItem[]> = []
    let responder: (questions: readonly AskUserQuestionItem[]) => Promise<AskUserQuestionAnswer> = async () => ({ answers: [] })

    ctx.provide('userQuestions', {
      ask: async (req: { questions: readonly AskUserQuestionItem[] }) => {
        receivedBatches.push(req.questions)
        return responder(req.questions)
      },
    } as never)

    // 1. Claude Code multi-question form (single-select + note, multi-select + custom Other).
    const claudeHandle = await ctx.agents.create({
      sessionId: brandString<SessionId>('session-choice-claude'),
      factory: 'claude-code',
      meta: { cwd: dir },
    })
    responder = async () => ({
      answers: [
        { id: 'q_0', selected: ['Edge'], custom: 'Cloudflare Workers' },
        { id: 'q_1', selected: ['Metrics', 'Tracing'], custom: 'Profiling' },
      ],
    })
    claudeHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[ASK_CLAUDE_CHOICES]' }],
      source: { kind: 'user' },
    }))
    await claudeHandle.agent.whenIdle()

    expect(receivedBatches[0]).toEqual([
      {
        id: 'q_0',
        header: 'Architecture',
        question: 'Choose the deployment topology',
        options: [
          { label: 'Edge', description: 'Global edge workers' },
          { label: 'Regional', description: 'Single region cluster' },
        ],
      },
      {
        id: 'q_1',
        header: 'Modules',
        question: 'Select optional modules',
        multiSelect: true,
        options: [
          { label: 'Metrics' },
          { label: 'Tracing' },
        ],
      },
    ])
    expect(assistantTexts(claudeHandle.agent.session)[0]).toContain(
      '"content":{"question_0_custom":"Cloudflare Workers","question_0":"Edge","question_1_custom":"Profiling","question_1":["Metrics","Tracing"]}',
    )
    await claudeHandle.dispose()

    // 2. Codex `request_user_input` choice card: custom-only "Other" answer, option + note, and user decline.
    const codexHandle = await ctx.agents.create({
      sessionId: brandString<SessionId>('session-choice-codex'),
      factory: 'codex',
      meta: { cwd: dir },
    })

    responder = async () => ({
      answers: [{ id: 'q_0', selected: [], custom: 'Turso libSQL' }],
    })
    codexHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[ASK_CODEX_CHOICES]' }],
      source: { kind: 'user' },
    }))
    await codexHandle.agent.whenIdle()

    // Confirm `<id>_note` companion did NOT leak as a second question, and `title`/`description` mapped to `question`/`header`.
    expect(receivedBatches[1]).toEqual([
      {
        id: 'q_0',
        header: 'Storage',
        question: 'Select session storage engine',
        options: [
          { label: 'SQLite', description: 'Local file DB' },
          { label: 'JSONL', description: 'Append-only log' },
        ],
      },
    ])
    expect(assistantTexts(codexHandle.agent.session)[0]).toContain('"action":"accept","content":{"storage":"Turso libSQL"}')

    // Option + note together on Codex choice card.
    responder = async () => ({
      answers: [{ id: 'q_0', selected: ['SQLite'], custom: 'Enable WAL mode' }],
    })
    codexHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[ASK_CODEX_CHOICES]' }],
      source: { kind: 'user' },
    }))
    await codexHandle.agent.whenIdle()
    expect(assistantTexts(codexHandle.agent.session)[1]).toContain(
      '"action":"accept","content":{"storage_note":"Enable WAL mode","storage":"SQLite"}',
    )

    // User dismissing the choice card causes `ask` to reject -> `DriverAgent` sends `{ action: "decline" }`.
    responder = async () => {
      throw new Error('user dismissed question card')
    }
    codexHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[ASK_CODEX_CHOICES]' }],
      source: { kind: 'user' },
    }))
    await codexHandle.agent.whenIdle()
    expect(assistantTexts(codexHandle.agent.session)[2]).toContain('"action":"decline"')

    await codexHandle.dispose()
  })

  it('handles Codex non-blocking async questions without failing the turn or stalling streaming', async () => {
    const { ctx, dir } = await setupLayer1Harness()

    const pendingAsks: Array<{
      questions: readonly AskUserQuestionItem[]
      signal: AbortSignal | undefined
      resolve: (answer: AskUserQuestionAnswer) => void
      reject: (error: Error) => void
    }> = []

    ctx.provide('userQuestions', {
      ask: (req: { questions: readonly AskUserQuestionItem[]; signal?: AbortSignal }) =>
        new Promise<AskUserQuestionAnswer>((resolve, reject) => {
          const entry = { questions: req.questions, signal: req.signal, resolve, reject }
          pendingAsks.push(entry)
          req.signal?.addEventListener('abort', () => {
            reject(new Error('question aborted'))
          }, { once: true })
        }),
    } as never)

    const codexHandle = await ctx.agents.create({
      sessionId: brandString<SessionId>('session-codex-async-questions'),
      factory: 'codex',
      meta: { cwd: dir },
    })

    // 1. Codex emits an async question, runs a command, and finishes the turn before the user responds.
    codexHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[ASK_CODEX_ASYNC_UNANSWERED]' }],
      source: { kind: 'user' },
    }))
    await codexHandle.agent.whenIdle()

    expect(pendingAsks).toHaveLength(1)
    expect(pendingAsks[0]?.questions).toEqual([{
      id: 'q_0',
      question: 'Where is person #4 in photos 17 and 18?',
    }])
    // Turn 1 succeeded cleanly with its text committed, and the question card stayed open for the user.
    const turnEndsAfterFirst = codexHandle.agent.session.snapshotEvents()
      .filter(event => event.type === 'turn/end')
      .map(event => event.data.reason.kind)
    expect(turnEndsAfterFirst).toEqual(['completed'])
    expect(assistantTexts(codexHandle.agent.session)[0]).toContain('Completed first pass while waiting for clarification.')
    expect(pendingAsks[0]?.signal?.aborted).toBe(false)

    // Answering the card after turn 1 finishes sends a follow-up turn automatically.
    pendingAsks[0]!.resolve({
      answers: [{ id: 'q_0', selected: [], custom: 'Show me the photos first' }],
    })
    await vi.waitFor(() => {
      expect(assistantTexts(codexHandle.agent.session)).toHaveLength(2)
    })
    await codexHandle.agent.whenIdle()
    expect(assistantTexts(codexHandle.agent.session)[1]).toContain('Follow-up received: > Where is person #4 in photos 17 and 18?')
    expect(assistantTexts(codexHandle.agent.session)[1]).toContain('Show me the photos first')

    // 2. Answering an async question while the turn is still live does not stall streaming and routes through approve().
    const streamedBeforeAnswer: string[] = []
    const offStream = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (agent.id !== codexHandle.agent.id) return
      if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') {
        streamedBeforeAnswer.push(frame.chunk.text)
      }
    }, { global: true })

    codexHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[ASK_CODEX_ASYNC_LIVE]' }],
      source: { kind: 'user' },
    }))
    await vi.waitFor(() => {
      expect(pendingAsks).toHaveLength(2)
      expect(streamedBeforeAnswer.join('')).toContain('Still streaming before answer')
    })
    offStream()

    pendingAsks[1]!.resolve({
      answers: [{ id: 'q_0', selected: [], custom: 'Yes keep them' }],
    })
    await codexHandle.agent.whenIdle()
    expect(assistantTexts(codexHandle.agent.session)[2]).toContain('Still streaming before answer | Steered answer: {"action":"accept","content":{"question_0":"Yes keep them"}}')

    // 3. Starting a new turn aborts any leftover unanswered post-turn async question card.
    codexHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[ASK_CODEX_ASYNC_UNANSWERED]' }],
      source: { kind: 'user' },
    }))
    await codexHandle.agent.whenIdle()
    expect(pendingAsks).toHaveLength(3)
    expect(pendingAsks[2]?.signal?.aborted).toBe(false)

    codexHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Move on to another topic' }],
      source: { kind: 'user' },
    }))
    await codexHandle.agent.whenIdle()
    expect(pendingAsks[2]?.signal?.aborted).toBe(true)

    await codexHandle.dispose()
  })

  it('manages cold resume via ownsSession, native fork, switchBlankSession guards, dormant release, and cancellation', async () => {
    const { ctx, dir, readTrace } = await setupLayer1Harness()

    // 1. Create via switchBlankSession, then verify switchBlankSession refuses replacing once turn 1 runs.
    const blank1 = await ctx.harnessRuntime.switchBlankSession({
      harness: 'claude-code',
      cwd: dir,
    })
    expect((await ctx.harnessRuntime.sessionHarness(blank1.sessionId)).harness).toBe('claude-code')

    const switched = await ctx.harnessRuntime.switchBlankSession({
      harness: 'codex',
      cwd: dir,
      replaceSessionId: blank1.sessionId,
    })
    await ctx.harnessRuntime.disposeBlankSession(blank1.sessionId)
    expect((await ctx.harnessRuntime.sessionHarness(switched.sessionId)).harness).toBe('codex')

    const liveAgent = ctx.agents.get(switched.sessionId)!
    liveAgent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Turn 1 before cold unload' }],
      source: { kind: 'user' },
    }))
    await liveAgent.whenIdle()
    const switchedMatch = /session=(native-new-[\d-]+)/.exec(assistantTexts(liveAgent.session)[0] ?? '')
    const switchedNativeId = switchedMatch?.[1]
    expect(switchedNativeId).toBeDefined()

    await expect(ctx.harnessRuntime.switchBlankSession({
      harness: 'antigravity',
      cwd: dir,
      replaceSessionId: switched.sessionId,
    })).rejects.toMatchObject({ code: 'harness/session-started' })

    // 2. Native fork via `createFromData(..., { factory: 'codex', sourceSessionId })` mints an independent native session id.
    const forkId = brandString<SessionId>('session-layer1-forked')
    const forkData = await ctx.sessionData.create(forkId, { cwd: dir })
    const forkHandle = await ctx.agents.createFromData(forkData, {
      factory: 'codex',
      sourceSessionId: switched.sessionId,
    })
    forkHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Turn on forked branch' }],
      source: { kind: 'user' },
    }))
    await forkHandle.agent.whenIdle()
    expect(assistantTexts(forkHandle.agent.session)[0]).toContain(`session=${switchedNativeId!}-fork-1`)
    await forkHandle.dispose()

    // 3. Dormant release (`closeDriverSession`) closes the idle ACP subprocess and resumes transparently on next turn.
    await ctx.harnessRuntime.closeDriverSession(switched.sessionId)
    liveAgent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Turn 2 after dormant release' }],
      source: { kind: 'user' },
    }))
    await liveAgent.whenIdle()
    expect(assistantTexts(liveAgent.session)[1]).toContain(`session=${switchedNativeId!}`)

    // 4. Unload an agent completely, then cold-resume via `ctx.agents.resume({ resumeSessionId })` WITHOUT passing `factory`.
    const firstTurnCount = ctx.agents.turnBoundaryOf(liveAgent.session).lastTurn
    expect(firstTurnCount).toBe(2)

    const coldId = brandString<SessionId>('session-layer1-cold-resume')
    const createdHandle = await ctx.agents.create({
      sessionId: coldId,
      factory: 'codex',
      meta: { cwd: dir },
    })
    createdHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Persist before restart' }],
      source: { kind: 'user' },
    }))
    await createdHandle.agent.whenIdle()
    const originalReply = assistantTexts(createdHandle.agent.session)[0] ?? ''
    const match = /session=(native-new-[\d-]+)/.exec(originalReply)
    const expectedNativeId = match?.[1]
    expect(expectedNativeId).toBeDefined()
    expect(expectedNativeId).not.toBe(switchedNativeId)
    await createdHandle.dispose()
    expect(ctx.agents.get(coldId)).toBeUndefined()

    const resumedHandle = await ctx.agents.resume({ resumeSessionId: coldId })
    resumedHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'After cold resume' }],
      source: { kind: 'user' },
    }))
    await resumedHandle.agent.whenIdle()
    expect(assistantTexts(resumedHandle.agent.session).at(-1)).toContain(`session=${expectedNativeId!}`)
    expect(ctx.agents.turnBoundaryOf(resumedHandle.agent.session).lastTurn).toBe(2)

    // 5. Cancellation mid-turn sends `session/cancel` and closes the DSH turn as `aborted`.
    const started = Promise.withResolvers<undefined>()
    const stopStream = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (agent.id === coldId && frame.type === 'chunk') started.resolve(undefined)
    })
    resumedHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[WAIT_FOR_CANCEL]' }],
      source: { kind: 'user' },
    }))
    await started.promise
    stopStream()
    resumedHandle.agent.cancel({ kind: 'user' })
    await resumedHandle.agent.whenIdle()

    const lastEnd = resumedHandle.agent.session.snapshotEvents().filter(e => e.type === 'turn/end').at(-1)
    expect(lastEnd).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'aborted' } } })
    const trace = await readTrace()
    expect(trace.some(e => e.method === 'session/cancel')).toBe(true)

    await resumedHandle.dispose()
  })

  it('exposes optional tools and systemPrompt injections on DriverAgent.ctx for agent/created listeners such as CUA', async () => {
    const { createScope } = await import('@deepseek-ai/dsh-scope')
    const { ctx, dir } = await setupLayer1Harness({ withStandardFactory: false })

    const registeredTools: string[] = []
    const registeredSections: string[] = []
    ctx.provide('tools', {
      register: (def: { name: string }) => {
        registeredTools.push(def.name)
        return () => {}
      },
      include: () => () => {},
    } as never)
    ctx.provide('systemPrompt', {
      section: (section: { name: string }) => {
        registeredSections.push(section.name)
        return () => {}
      },
    } as never)
    await new Promise(resolve => setTimeout(resolve, 20))

    // Simulate a host plugin (like @deepseek-ai/dsh-cua) that attaches per-agent
    // tool and system-prompt registrations via createScope(agent.ctx, agent).
    const detachListener = ctx.on('agent/created', ({ agent }) => {
      const scope = createScope(agent.ctx, agent)
      scope.ctx.tools.register({ name: 'cua_probe' } as never)
      scope.ctx.systemPrompt.section({ name: 'cua_probe_section', text: () => '' } as never)
    })

    const switched = await ctx.harnessRuntime.switchBlankSession({
      harness: 'claude-code',
      cwd: dir,
    })
    detachListener()

    expect(switched.harness).toBe('claude-code')
    expect(registeredTools).toContain('cua_probe')
    expect(registeredSections).toContain('cua_probe_section')
  })
})
