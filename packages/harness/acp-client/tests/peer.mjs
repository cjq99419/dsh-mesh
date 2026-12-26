/** Keyless ACP v1 stdio peer. No model, account, or native transcript access. */
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'

const scenario = process.env.ACP_SCENARIO
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const reply = (id, result) => send({ id, result })
let sessionId = 'external-1'
let promptId
const update = (update, target = sessionId) => send({ method: 'session/update', params: { sessionId: target, update } })
const text = (text, role = 'agent_message_chunk', target) => update({ sessionUpdate: role, content: { type: 'text', text } }, target)
const select = (id, category, values) => ({
  type: 'select', id, category, name: id, currentValue: values[0],
  options: values.map(value => ({ value, name: value })),
})
const configOptions = [
  select('engine', 'model', ['first', 'second']),
  select('thought', 'thought_level', ['low', 'high']),
  select('permissions', 'mode', ['default', 'workspace-write', 'read-only', 'plan', 'acceptEdits', 'agent-full-access']),
]
const air = payload => ({ jetbrains: { air: { version: 1, ...payload } } })
if (scenario === 'levels') {
  configOptions[0].options[1]._meta = air({ reasoningEfforts: { values: ['low'], recommended: 'low' } })
}
const session = () => ({ sessionId, configOptions })
function history() {
  text('other session', 'user_message_chunk', 'unrelated')
  text('question', 'user_message_chunk')
  text('private', 'agent_thought_chunk')
  text('ans')
  text('wer')
  text('unfinished', 'user_message_chunk')
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line)
  if (process.env.ACP_TRACE) appendFileSync(process.env.ACP_TRACE, JSON.stringify({ method, params, result }) + '\n')
  switch (method) {
    case 'initialize':
      if (scenario === 'silent') break
      reply(id, {
        protocolVersion: scenario === 'version' ? 2 : 1,
        agentInfo: { name: 'fixture', version: '1' },
        authMethods: [
          { id: 'api-key', name: 'Key' },
          ...(params.clientCapabilities.auth?._meta?.gateway ? [{ id: 'gateway', name: 'Gateway' }] : []),
        ],
        agentCapabilities: {
          ...(scenario === 'agy' ? { _meta: { antigravity: { systemPrompt: { append: true }, turnUsage: true } } } : {}),
          loadSession: scenario !== 'limited', auth: { status: {} },
          promptCapabilities: scenario === 'limited' ? {} : { image: true, embeddedContext: true },
          sessionCapabilities: scenario === 'limited' ? {} : {
            options: {}, close: {}, list: {}, fork: {}, archive: {},
            ...(scenario === 'agy' ? {} : { systemPrompt: {} }),
            ...(scenario === 'load' ? {} : { resume: {} }),
          },
        },
        _meta: { sessionRead: { supported: true } },
      })
      break
    case 'authenticate':
    case 'session/close':
    case 'session/archive':
    case 'session/unarchive':
      reply(id, {})
      break
    case 'auth/status':
      reply(id, { state: scenario === 'auth' ? 'unauthenticated' : 'authenticated' })
      break
    case 'session/list':
      reply(id, { sessions: [{ sessionId: params.cursor ?? 'source', cwd: process.cwd() }], ...(!params.cursor ? { nextCursor: 'next' } : {}) })
      break
    case '_session/read':
      sessionId = params.sessionId
      history()
      reply(id, {})
      break
    case 'session/fork':
      reply(id, { sessionId: scenario === 'alias' ? params.sessionId : 'fork' })
      break
    case 'session/options':
      reply(id, { configOptions })
      break
    case 'session/new':
    case 'session/load':
    case 'session/resume':
      if (params.sessionId) sessionId = params.sessionId
      if (method === 'session/load') history()
      reply(id, session())
      update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'status', description: 'Status' }] })
      break
    case 'session/set_config_option':
      if (scenario !== 'ignored') configOptions.find(o => o.id === params.configId).currentValue = params.value
      reply(id, { configOptions })
      break
    case 'session/prompt':
      promptId = id
      text('wrong', 'agent_message_chunk', 'other')
      text('reason', 'agent_thought_chunk')
      if (scenario === 'exit') process.exit(3)
      if (scenario === 'expired') send({ method: 'auth/status_update', params: { state: 'unauthenticated' } })
      if (scenario === 'terminal') {
        reply(id, { stopReason: 'end_turn', _meta: air({ sessionFailure: { severity: 'error', title: 'Model unavailable' } }) })
        break
      }
      if (scenario === 'agy' || scenario === 'quota') {
        const turnUsage = { inputTokens: 8, outputTokens: 4, cachedInputTokens: 2, totalTokens: 12 }
        reply(id, { stopReason: 'end_turn', _meta: scenario === 'agy' ? { antigravity: { turnUsage } } : { quota: { token_count: turnUsage } } })
        break
      }
      if (scenario === 'mode-change') {
        configOptions[2].currentValue = 'agent-full-access'
        update({ sessionUpdate: 'current_mode_update', currentModeId: 'agent-full-access' })
      }
      if (scenario === 'multi') {
        update({ sessionUpdate: 'token_usage', usage: { totalTokens: 5, inputTokens: 3, outputTokens: 2, cachedReadTokens: 1 } })
        update({ sessionUpdate: 'usage_update', used: 500, size: 1000, cumulativeUsage: { totalTokens: 900 } })
      }
      if (scenario === 'cancel' || scenario === 'stuck') break
      if (scenario === 'refusal') {
        reply(id, { stopReason: 'refusal' })
        break
      }
      if (scenario === 'interactive' || scenario === 'disappear') {
        send({ id: 90, method: 'session/request_permission', params: {
          sessionId, toolCall: { toolCallId: 'tool', title: 'Edit', rawInput: { path: 'a' } },
          options: [{ optionId: 'never', name: 'Never', kind: 'reject_always' },
            { optionId: 'once', name: 'Once', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }],
        } })
        if (scenario === 'disappear') setTimeout(() => process.exit(2), 50)
        break
      }
      update({ sessionUpdate: 'tool_call', toolCallId: 'tool', title: 'Read', status: 'pending' })
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool', rawInput: { path: 'example' }, status: 'in_progress' })
      if (scenario === 'unfinished') {
        reply(id, { stopReason: 'end_turn' })
        break
      }
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed', rawOutput: 'result' })
      text('hello')
      update({ sessionUpdate: 'token_usage', usage: { totalTokens: 9, inputTokens: 6, outputTokens: 3, cachedReadTokens: 1 } })
      update({ sessionUpdate: 'session_info_update', title: 'New title' })
      reply(id, { stopReason: 'end_turn', _meta: { quota: { token_count: { totalTokens: 14 } } } })
      break
    case 'session/cancel':
      if (scenario !== 'stuck') reply(promptId, { stopReason: 'cancelled' })
      break
    case undefined:
      if (id === 90) send({ id: 91, method: 'elicitation/create', params: {
        mode: 'form', sessionId, message: 'Choose', requestedSchema: { type: 'object', properties: {
          pick: { type: 'string', oneOf: [{ title: 'First', const: 'a' }] },
          picks: { type: 'array', items: { type: 'string', enum: ['b', 'c'] } },
        } },
      } })
      else reply(promptId, { stopReason: 'end_turn' })
      break
    default:
      send({ id, error: { code: -32601, message: 'Unsupported' } })
  }
}
