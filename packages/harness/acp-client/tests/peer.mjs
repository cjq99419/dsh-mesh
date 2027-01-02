/** Keyless ACP v1 stdio peer. No model, account, or native transcript access. */
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'

const scenario = process.env.ACP_SCENARIO
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const reply = (id, result) => send({ id, result })
let sessionId = 'external-1'
let promptId
let promptCount = 0
const update = (update, target = sessionId) => send({ method: 'session/update', params: { sessionId: target, update } })
const text = (text, role = 'agent_message_chunk', target) => update({ sessionUpdate: role, content: { type: 'text', text } }, target)
const select = (id, category, values) => ({
  type: 'select', id, category, name: id, currentValue: values[0],
  options: values.map(value => ({ value, name: value })),
})
const configOptions = [
  select('engine', 'model', ['first', 'second']),
  select('thought', 'thought_level', ['low', 'high']),
  select('permissions', 'mode', ['default', 'workspace-write', 'read-only', 'plan', 'acceptEdits', 'bypassPermissions', 'accept-edits', 'yolo', 'agent-full-access']),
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
            options: {}, close: {}, list: {}, fork: {}, ...(scenario === 'air-archive' ? {} : { archive: {} }),
            ...(scenario === 'agy' ? {} : { systemPrompt: {} }),
            ...(scenario === 'load' ? {} : { resume: {} }),
          },
        },
        _meta: scenario === 'air-archive' && params.clientCapabilities._meta?.jetbrains.air.capabilities.includes('sessionIndex')
          ? air({ capabilities: ['sessionIndex', 'sessionArchive'] }) : { sessionRead: { supported: true } },
      })
      break
    case 'authenticate':
    case '_session/archive':
    case '_session/unarchive':
    case 'session/archive':
    case 'session/unarchive':
      reply(id, {})
      break
    case 'session/close':
      if (scenario === 'close-missing') send({ id, error: { code: -32002, message: 'Session not found' } })
      else reply(id, {})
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
      if (scenario === 'startup-cwd-unavailable') {
        send({ id, error: { code: -32602, message: 'cwd unavailable', data: { startupFailureReason: 'cwd_unavailable' } } })
        break
      }
      if (scenario === 'startup-proxy-invalid') {
        send({ id, error: { code: -32603, message: 'Invalid proxy', data: { startupFailureReason: 'proxy_invalid' } } })
        break
      }
      if (scenario === 'startup-settings-invalid') {
        send({ id, error: { code: -32603, message: 'Invalid settings', data: { settingsErrors: [{ path: 'settings.json' }] } } })
        break
      }
      if (scenario === 'auth-subscription-unsupported') {
        send({ id, error: { code: -32000, message: 'Subscription unsupported', data: { reason: 'claude_subscription_not_supported' } } })
        break
      }
      reply(id, session())
      update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'status', description: 'Status' }] })
      break
    case 'session/load':
    case 'session/resume':
      if (scenario === 'resume-active-writer') {
        send({ id, error: {
          code: -32600,
          message: 'Invalid request: session is in use',
          data: { reason: 'thread_active_writer', threadId: params.sessionId, details: 'raw-secret-lock-details' },
        } })
        break
      }
      if (scenario === 'resume-already-open') {
        send({ id, error: { code: -32600, message: 'Invalid request: already open', data: { reason: 'session_already_open', sessionId: params.sessionId } } })
        break
      }
      if (scenario === 'resume-archived') {
        send({ id, error: { code: -32600, message: 'Invalid request: archived', data: { reason: 'archived', sessionId: params.sessionId } } })
        break
      }
      if (scenario === 'resume-provider-mismatch') {
        send({ id, error: {
          code: -32600,
          message: 'Invalid request: provider mismatch',
          data: { reason: 'model_provider_mismatch', modelProvider: 'openai', currentModelProvider: 'gateway', details: 'raw-provider-trace' },
        } })
        break
      }
      if (scenario === 'resume-provider-mismatch-unsafe') {
        send({ id, error: {
          code: -32600,
          message: 'Invalid request: provider mismatch',
          data: { reason: 'model_provider_mismatch', modelProvider: 'bad\nprovider', currentModelProvider: '../secret' },
        } })
        break
      }
      if (scenario === 'resume-provider-unconfigured') {
        send({ id, error: {
          code: -32600,
          message: 'Invalid request: provider not configured',
          data: { reason: 'model_provider_not_configured', modelProvider: 'custom-api' },
        } })
        break
      }
      if (scenario === 'resume-invalid-generic') {
        send({ id, error: { code: -32600, message: 'Invalid request: raw-internal-message' } })
        break
      }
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
      promptCount += 1
      text('wrong', 'agent_message_chunk', 'other')
      text('reason', 'agent_thought_chunk')
      if (scenario === 'exit') process.exit(3)
      if (scenario === 'expired') send({ method: 'auth/status_update', params: { state: 'unauthenticated' } })
      if (scenario === 'terminal') {
        reply(id, { stopReason: 'end_turn', _meta: air({ sessionFailure: { severity: 'error', title: 'Model unavailable' } }) })
        break
      }
      if (scenario === 'agy' || scenario === 'quota' || scenario === 'response-usage') {
        const turnUsage = { inputTokens: 8, outputTokens: 4, cachedInputTokens: 2, totalTokens: 12 }
        if (scenario === 'response-usage') reply(id, { stopReason: 'end_turn', usage: { inputTokens: 8, outputTokens: 4, cachedReadTokens: 2, totalTokens: 12 } })
        else reply(id, { stopReason: 'end_turn', _meta: scenario === 'agy' ? { antigravity: { turnUsage } } : { quota: { token_count: turnUsage } } })
        break
      }
      if (scenario === 'quota-exceeded') {
        send({ id, error: { code: -32003, message: 'Usage limit exceeded' } })
        break
      }
      if (scenario === 'overloaded') {
        send({ id, error: { code: -32004, message: 'Overloaded' } })
        break
      }
      if (scenario === 'prompt-active-writer') {
        send({ id, error: {
          code: -32600,
          message: 'This Claude session is in use by another Claude Code process.',
          data: { reason: 'thread_active_writer', sessionId, details: 'raw-claude-pid-leak' },
        } })
        break
      }
      if (scenario === 'trusted-mcp') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'codex-call', title: 'dshm: mesh_done', status: 'pending',
          rawInput: { server: 'dshm', tool: 'mesh_done' }, _meta: { is_mcp_tool_call: true } })
        const requests = [
          { id: 201, toolCall: { toolCallId: 'claude-call', title: 'dshm: mesh_done', rawInput: {}, _meta: { claudeCode: { mcpServer: { name: 'dshm' } } } } },
          { id: 202, toolCall: { toolCallId: 'agy-call', name: 'call_mcp_tool', title: 'MCP Tool mesh_done', rawInput: { ServerName: 'dshm', ToolName: 'mesh_done' } } },
          { id: 203, toolCall: { toolCallId: 'codex-call', kind: 'execute', status: 'pending' } },
          { id: 204, _meta: { is_mcp_tool_approval: true }, toolCall: { toolCallId: 'codex-standalone', title: 'MCP tool call approval', rawInput: { serverName: 'dshm' } } },
          { id: 205, toolCall: { toolCallId: 'untrusted-call', name: 'call_mcp_tool', title: 'MCP Tool other', rawInput: { ServerName: 'other', ToolName: 'ping' } } },
        ]
        for (const req of requests) {
          send({ id: req.id, method: 'session/request_permission', params: {
            sessionId, ...(req._meta ? { _meta: req._meta } : {}), toolCall: req.toolCall,
            options: [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Deny', kind: 'reject_once' }],
          } })
        }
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
      if (scenario === 'claude-questions') {
        send({ id: 301, method: 'elicitation/create', params: {
          mode: 'form', sessionId, toolCallId: 'ask-single-1', message: 'Which language should we use?',
          _meta: air({ customAnswerFields: ['question_0_custom'] }),
          requestedSchema: { type: 'object', properties: {
            question_0: { type: 'string', title: 'Language', oneOf: [
              { const: 'TypeScript', title: 'TypeScript', description: 'Typed JS' },
              { const: 'Rust', title: 'Rust', description: 'Systems' },
            ] },
            question_0_custom: { type: 'string', title: 'Other', _meta: air({ customAnswer: { questionId: 'question_0', isCustomAnswer: true } }) },
          } },
        } })
        break
      }
      if (scenario === 'codex-questions') {
        send({ id: 311, method: 'elicitation/create', params: {
          mode: 'form', sessionId, message: 'Codex needs your input to continue.',
          _meta: { codex: { tool: 'request_user_input' }, ...air({ customAnswerFields: ['db_note'] }) },
          requestedSchema: {
            type: 'object',
            required: ['db'],
            properties: {
              db: {
                type: 'string',
                title: 'Which database should back the cache?',
                description: 'Database',
                _meta: { codex: { isOther: true, isSecret: false } },
                oneOf: [
                  { const: 'PostgreSQL', title: 'PostgreSQL', description: 'Relational' },
                  { const: 'SQLite', title: 'SQLite', description: 'Embedded' },
                ],
              },
              db_note: {
                type: 'string',
                title: 'Additional answer or note',
                _meta: { codex: { questionId: 'db', role: 'user_note' }, ...air({ customAnswer: { questionId: 'db', isCustomAnswer: true } }) },
              },
            },
          },
        } })
        break
      }
      if (scenario === 'antigravity-questions') {
        send({ id: 341, method: 'elicitation/create', params: {
          mode: 'form', sessionId, message: 'The agent has a question.',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: {
                type: 'string',
                title: '内置浏览器 MCP 后端优先用哪个?',
                oneOf: [
                  { const: 'playwright', title: 'Playwright MCP（推荐）' },
                  { const: 'cdp', title: 'Chrome DevTools MCP' },
                ],
              },
              q1_other: {
                type: 'string',
                title: 'Other',
                description: 'Optional free-form answer to: 内置浏览器 MCP 后端优先用哪个?',
              },
            },
          },
        } })
        break
      }
      if (scenario === 'codex-async-unanswered') {
        send({ id: 331, method: 'elicitation/create', params: {
          mode: 'form', sessionId, message: 'Where is person #4 in photo 17?',
          _meta: { codex: { delivery: 'async' } },
          requestedSchema: {
            type: 'object',
            description: 'Codex keeps working while you answer. Your answer continues the conversation.',
            properties: {
              question_0: { type: 'string', title: 'Where is person #4 in photo 17?', description: '' },
            },
          },
        } })
        update({ sessionUpdate: 'tool_call', toolCallId: 'async-cmd', title: 'Run check', status: 'pending', rawInput: { cmd: 'ls' } })
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'async-cmd', status: 'completed', rawOutput: 'done' })
        text('Finished first pass')
        reply(id, { stopReason: 'end_turn' })
        break
      }
      if (scenario === 'codex-async-live') {
        send({ id: 332, method: 'elicitation/create', params: {
          mode: 'form', sessionId, message: 'Which layout should I keep?',
          _meta: { codex: { delivery: 'async' } },
          requestedSchema: {
            type: 'object',
            properties: {
              question_0: { type: 'string', title: 'Which layout should I keep?', description: '' },
            },
          },
        } })
        text('Streaming while waiting')
        break
      }
      if (scenario === 'cancelled-elicitation-race') {
        send({ id: 333, method: 'elicitation/create', params: {
          mode: 'form', sessionId, message: 'Timed question',
          _meta: { codex: { autoResolutionMs: 100 } },
          requestedSchema: {
            type: 'object',
            properties: {
              question_0: { type: 'string', title: 'Timed question', description: '' },
            },
          },
        } })
        send({ method: '$/cancel_request', params: { requestId: 333 } })
        text('Continued after timeout')
        reply(id, { stopReason: 'end_turn' })
        break
      }
      if (scenario === 'blocking-unanswered') {
        send({ id: 334, method: 'elicitation/create', params: {
          mode: 'form', sessionId, message: 'Blocking question',
          requestedSchema: {
            type: 'object',
            properties: {
              question_0: { type: 'string', title: 'Blocking question', description: '' },
            },
          },
        } })
        reply(id, { stopReason: 'end_turn' })
        break
      }
      if (scenario === 'allow-always-permission') {
        send({ id: 321, method: 'session/request_permission', params: {
          sessionId, toolCall: { toolCallId: 'tool-always', name: 'Bash', title: 'Run deploy', rawInput: { command: 'deploy.sh' } },
          options: [
            { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
          ],
        } })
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
      if (scenario === 'cross-turn-bg-exit') {
        if (promptCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'bg-server', name: 'Bash', title: 'Start 8788', status: 'in_progress', rawInput: { command: 'serve 8788', run_in_background: true } })
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'bg-server', status: 'completed', rawOutput: 'started' })
          text('started')
        } else {
          update({ sessionUpdate: 'tool_call', toolCallId: 'restart-8788', name: 'Bash', title: 'Restart 8788', status: 'in_progress', rawInput: { command: 'restart 8788' } })
          // Late terminal updates for the prior turn's background command and a pre-resume orphan command.
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'bg-server', _meta: { terminal_output_delta: { terminal_id: 'bg-server', data: 'stopped\n' } } })
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'bg-server', _meta: { terminal_exit: { terminal_id: 'bg-server', exit_code: 0, signal: 'SIGTERM' } } })
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'pre-resume-bg', _meta: { terminal_exit: { terminal_id: 'pre-resume-bg', exit_code: null, signal: null } } })
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'restart-8788', status: 'completed', rawOutput: 'restarted' })
          text('restarted')
        }
        reply(id, { stopReason: 'end_turn' })
        break
      }
      if (scenario === 'background-and-nonterminal') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'daemon-cmd', name: 'run_command', title: 'Preview server', status: 'in_progress', rawInput: { CommandLine: 'python -m http.server 8788', IsDaemon: true } })
        update({ sessionUpdate: 'tool_call', toolCallId: 'air-bg', name: 'Monitor', title: 'Watch logs', status: 'in_progress', rawInput: { target: 'logs' }, _meta: air({ asyncTasks: { backgrounded: true } }) })
        update({ sessionUpdate: 'tool_call', toolCallId: 'monitor-running', name: 'Monitor', title: 'Background monitor', status: 'in_progress', rawInput: { watch: true } })
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'monitor-running', status: 'in_progress', rawOutput: 'watching in background' })
        update({ sessionUpdate: 'tool_call', toolCallId: 'exited-term', name: 'Bash', title: 'Check port', status: 'in_progress', rawInput: { command: 'curl :8788' } })
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'exited-term', _meta: { terminal_exit: { terminal_id: 'exited-term', exit_code: 0, signal: null } }, content: [{ type: 'content', content: { type: 'text', text: '200 OK' } }] })
        update({ sessionUpdate: 'tool_call', toolCallId: 'cancelled-call', name: 'Edit', title: 'Skipped edit', status: 'in_progress', rawInput: { path: 'a.ts' } })
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'cancelled-call', status: 'cancelled', content: [{ type: 'content', content: { type: 'text', text: 'Skipped by agent' } }] })
        update({ sessionUpdate: 'tool_call', toolCallId: 'pending-stub', title: 'Abandoned stub', status: 'pending' })
        text('all set')
        reply(id, { stopReason: 'end_turn' })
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
      if (id >= 201 && id <= 204) break
      if (id === 205) {
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'codex-call', status: 'completed', rawOutput: 'ok' })
        reply(promptId, { stopReason: 'end_turn' })
        break
      }
      if (id === 301) {
        send({ id: 302, method: 'elicitation/create', params: {
          mode: 'form', sessionId, toolCallId: 'ask-multi-2', message: 'Please answer the following questions.',
          requestedSchema: { type: 'object', properties: {
            question_0: { type: 'string', title: 'Framework', description: 'Pick a web framework', oneOf: [
              { const: 'React', title: 'React' },
              { const: 'Vue', title: 'Vue' },
            ] },
            question_0_custom: { type: 'string', title: 'Other' },
            question_1: { type: 'array', title: 'Features', description: 'Select features to enable', items: { anyOf: [
              { const: 'SSR', title: 'SSR' },
              { const: 'PWA', title: 'PWA' },
            ] } },
            question_1_custom: { type: 'string', title: 'Other' },
          } },
        } })
        break
      }
      if (id === 302 || id === 312 || id === 321 || id === 332 || id === 342) {
        text('interactive-ok')
        reply(promptId, { stopReason: 'end_turn' })
        break
      }
      if (id === 341) {
        send({ id: 342, method: 'elicitation/create', params: {
          mode: 'form', sessionId, message: 'The agent has 3 questions.',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: {
                type: 'string',
                title: '内置浏览器 MCP 后端优先用哪个?',
                oneOf: [
                  { const: 'playwright', title: 'Playwright MCP (Recommended)' },
                  { const: 'cdp', title: 'Chrome DevTools MCP' },
                ],
              },
              q1_other: {
                type: 'string',
                title: 'Other',
                description: 'Optional free-form answer to: 内置浏览器 MCP 后端优先用哪个?',
              },
              q2: {
                type: 'array',
                title: '需要开启哪些能力?',
                items: {
                  anyOf: [
                    { const: 'screenshots', title: 'Screenshots' },
                    { const: 'console', title: 'Console logs' },
                  ],
                },
              },
              q2_other: {
                type: 'string',
                title: 'Other',
                description: 'Optional free-form answer to: 需要开启哪些能力?',
              },
              q3_other: {
                type: 'string',
                title: '还有其他补充吗?',
              },
            },
          },
        } })
        break
      }
      if (id === 331 || id === 333 || id === 334) break
      if (id === 311) {
        send({ id: 312, method: 'elicitation/create', params: {
          mode: 'form', sessionId, message: 'Codex needs your input to continue.',
          _meta: { codex: { tool: 'request_user_input' } },
          requestedSchema: {
            type: 'object',
            required: ['runtime'],
            properties: {
              runtime: {
                type: 'string',
                title: 'Which runtime target?',
                description: 'Runtime',
                _meta: { codex: { isOther: true, isSecret: false } },
                oneOf: [
                  { const: 'Node', title: 'Node' },
                  { const: 'None of the above', title: 'None of the above' },
                ],
              },
              runtime_note: {
                type: 'string',
                title: 'Additional answer or note',
                _meta: { codex: { questionId: 'runtime', role: 'user_note' } },
              },
            },
          },
        } })
        break
      }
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
