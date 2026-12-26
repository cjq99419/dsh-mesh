// Layer 2 Web E2E suite: full-stack interaction between the browser chat dialog UI
// (Hero engine selector, header/sidebar badges, composer model & reasoning effort
// dropdowns, access-mode permission picker, Approval card, Choice/Question card,
// and page-reload cold resume) and external ACP drivers mounted via DriverAgentFactory
// and HarnessRuntimeService.
import { chmod, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const MODE = webSnapshotMode()

const DIALOG_ACP_PEER_SCRIPT = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const tracePath = process.env.ACP_TRACE
const log = (entry) => {
  if (tracePath) appendFileSync(tracePath, JSON.stringify(entry) + '\\n')
}
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
const reply = (id, result) => send({ id, result })

let sessionId = 'dialog-native-initial'
let seq = 0
let activePromptId = null
let pendingKind = null

const air = (payload) => ({ jetbrains: { air: { version: 1, ...payload } } })
const configOptions = [
  {
    type: 'select',
    id: 'model',
    category: 'model',
    name: 'Model',
    currentValue: 'codex-alpha',
    options: [
      {
        value: 'codex-alpha',
        name: 'Codex Alpha',
        description: 'Balanced coding model',
        _meta: air({ reasoningEfforts: { values: ['low', 'medium', 'high'], recommended: 'medium' } }),
      },
      {
        value: 'codex-turbo',
        name: 'Codex Turbo',
        description: 'Fast iteration model',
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
    currentValue: 'workspace-write',
    options: [
      'default',
      'read-only',
      'workspace-write',
      'agent-full-access',
      'plan',
      'acceptEdits',
      'bypassPermissions',
    ].map(value => ({ value, name: value })),
  },
]

const update = (payload) => send({ method: 'session/update', params: { sessionId, update: payload } })
const emitText = (text) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line)
  log({ method: method ?? 'response', id, params, result })

  if (method === undefined) {
    if (pendingKind === 'approval') {
      pendingKind = null
      const outcome = result?.outcome
      const approved = outcome?.outcome === 'selected' && outcome.optionId === 'allow-once'
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'dialog-call-1',
        status: approved ? 'completed' : 'failed',
        rawOutput: approved ? 'deploy-ok' : 'deploy-rejected',
      })
      emitText(approved ? ('APPROVAL_RESULT:allowed:' + outcome.optionId) : 'APPROVAL_RESULT:denied')
      reply(activePromptId, { stopReason: 'end_turn', usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 } })
      continue
    }
    if (pendingKind === 'codex-choice') {
      pendingKind = null
      emitText('CODEX_CHOICE_RESULT:' + JSON.stringify(result))
      reply(activePromptId, { stopReason: 'end_turn', usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 } })
      continue
    }
    if (pendingKind === 'multi-choice') {
      pendingKind = null
      emitText('MULTI_CHOICE_RESULT:' + JSON.stringify(result))
      reply(activePromptId, { stopReason: 'end_turn', usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 } })
      continue
    }
    continue
  }

  switch (method) {
    case 'initialize':
      reply(id, {
        protocolVersion: 1,
        agentInfo: { name: 'dialog-acp-peer', version: '1.0.0' },
        authMethods: [{ id: 'api-key', name: 'API Key' }],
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
        },
      })
      break
    case 'auth/status':
      reply(id, { state: 'authenticated' })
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
      seq += 1
      sessionId = 'dialog-native-' + String(process.pid) + '-' + String(seq)
      reply(id, { sessionId, configOptions })
      break
    case 'session/resume':
    case 'session/load':
      sessionId = params.sessionId
      reply(id, { sessionId, configOptions })
      break
    case 'session/fork':
      seq += 1
      reply(id, { sessionId: params.sessionId + '-fork-' + String(seq) })
      break
    case 'session/set_config_option': {
      const opt = configOptions.find(item => item.id === params.configId)
      if (opt) opt.currentValue = params.value
      reply(id, { configOptions })
      break
    }
    case 'session/cancel':
      if (activePromptId !== null) {
        const toCancel = activePromptId
        activePromptId = null
        pendingKind = null
        reply(toCancel, { stopReason: 'cancelled' })
      }
      break
    case 'session/prompt': {
      activePromptId = id
      const promptText = (params.prompt || [])
        .map(part => (part.type === 'text' ? part.text : ''))
        .join(' ')

      if (promptText.includes('[DIALOG_APPROVAL]')) {
        pendingKind = 'approval'
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 'dialog-call-1',
          name: 'Bash',
          title: 'Deploy preview build',
          rawInput: { command: './scripts/deploy-preview.sh --env staging' },
          status: 'pending',
        })
        send({
          id: 701,
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: {
              toolCallId: 'dialog-call-1',
              name: 'Bash',
              title: 'Deploy preview build',
              rawInput: { command: './scripts/deploy-preview.sh --env staging' },
            },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
          },
        })
        break
      }

      if (promptText.includes('[DIALOG_CODEX_CHOICE]')) {
        pendingKind = 'codex-choice'
        send({
          id: 702,
          method: 'elicitation/create',
          params: {
            mode: 'form',
            sessionId,
            message: 'Codex needs your input to continue.',
            _meta: { codex: { tool: 'request_user_input' }, ...air({ customAnswerFields: ['target_note'] }) },
            requestedSchema: {
              type: 'object',
              required: ['target'],
              properties: {
                target: {
                  type: 'string',
                  title: 'Which deployment target should we use?',
                  description: 'Target',
                  _meta: { codex: { isOther: true, isSecret: false } },
                  oneOf: [
                    { const: 'Staging', title: 'Staging', description: 'Pre-release verification cluster' },
                    { const: 'Production', title: 'Production', description: 'Live production cluster' },
                  ],
                },
                target_note: {
                  type: 'string',
                  title: 'Additional answer or note',
                  _meta: {
                    codex: { questionId: 'target', role: 'user_note' },
                    ...air({ customAnswer: { questionId: 'target', isCustomAnswer: true } }),
                  },
                },
              },
            },
          },
        })
        break
      }

      if (promptText.includes('[DIALOG_MULTI_CHOICE]')) {
        pendingKind = 'multi-choice'
        send({
          id: 703,
          method: 'elicitation/create',
          params: {
            mode: 'form',
            sessionId,
            toolCallId: 'dialog-ask-multi',
            message: 'Please answer the following questions.',
            requestedSchema: {
              type: 'object',
              properties: {
                question_0: {
                  type: 'string',
                  title: 'Framework',
                  description: 'Pick a frontend framework',
                  oneOf: [
                    { const: 'React', title: 'React', description: 'Component library' },
                    { const: 'Vue', title: 'Vue', description: 'Progressive framework' },
                  ],
                },
                question_0_custom: { type: 'string', title: 'Other' },
                question_1: {
                  type: 'array',
                  title: 'Telemetry',
                  description: 'Select telemetry features',
                  items: {
                    anyOf: [
                      { const: 'Metrics', title: 'Metrics', description: 'Prometheus counters' },
                      { const: 'Tracing', title: 'Tracing', description: 'OpenTelemetry spans' },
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

      const activeModel = configOptions.find(item => item.id === 'model')?.currentValue
      const activeEffort = configOptions.find(item => item.id === 'thought')?.currentValue
      const activeMode = configOptions.find(item => item.id === 'mode')?.currentValue
      emitText('SESSION_ID:' + sessionId + ' STATE:model=' + activeModel + '|effort=' + activeEffort + '|mode=' + activeMode)
      reply(id, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } })
      break
    }
    default:
      send({ id, error: { code: -32601, message: 'Unsupported method' } })
  }
}
`

async function sendDialogMessage(page: Page, text: string): Promise<void> {
  const input = page.locator('[data-composer-input]').first()
  await input.waitFor({ timeout: 15_000 })
  await expect.poll(() => input.isEnabled(), { timeout: 15_000 }).toBe(true)
  await input.fill(text)
  await input.press('Enter')
}

describe.skipIf(MODE === 'record' || process.platform === 'win32')('Layer 2 web e2e: external ACP harness <-> frontend dialog interactions', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    const peerPath = join(scaffold.workspaceCwd, 'dialog-acp-peer.mjs')
    const tracePath = join(scaffold.workspaceCwd, 'dialog-acp-trace.jsonl')
    await writeFile(peerPath, DIALOG_ACP_PEER_SCRIPT, 'utf8')
    await chmod(peerPath, 0o755)
    await writeFile(tracePath, '', 'utf8')

    for (const harness of ['codex', 'claude-code'] as const) {
      const status = await scaffold.ctx.harnessRuntime.saveConfig({
        harness,
        executablePath: peerPath,
        extraEnv: { ACP_TRACE: tracePath },
      })
      expect(status.status).toBe('ready')
      await scaffold.ctx.harnessRuntime.refreshModels(harness)
    }
    await scaffold.ctx.harnessRuntime.completeOnboarding()

    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    try {
      await page.locator('[data-harness-onboarding-skip]').click({ timeout: 2_000 })
    } catch (_alreadyCompleted: unknown) {
      // Onboarding was already marked complete on the Host before navigation.
    }
    await connectFreshWorkspace(page, scaffold.workspaceCwd, 'harness-dialog-e2e')
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('drives engine selection, model/effort dropdowns, permission mode, approval cards, choice cards, and cold reload resume end-to-end', async () => {
    onTestFailed(() => saveFailureShot(page, 'harness-dialog-interactions'))

    // 1. Hero engine identification & switching (`DSH (Standard)`, `Claude Code`, `Codex`, `Antigravity`).
    const heroChip = page.locator('[data-harness-chip]')
    await heroChip.waitFor({ timeout: 15_000 })
    await heroChip.click()
    for (const label of ['DSH (Standard)', 'Claude Code', 'Codex', 'Antigravity']) {
      await expect.poll(() => page.getByRole('menuitem', { name: label, exact: true }).count(), { timeout: 10_000 }).toBe(1)
    }
    await page.getByRole('menuitem', { name: 'Codex', exact: true }).click()
    await expect.poll(() => heroChip.getAttribute('data-harness-id'), { timeout: 20_000 }).toBe('codex')

    // 2. Composer model catalog & per-model reasoning effort selection.
    const modelTrigger = page.locator('[data-harness-model-select="codex"]')
    await expect.poll(() => modelTrigger.innerText(), { timeout: 15_000 }).toContain('Codex Alpha')
    await modelTrigger.click()
    await expect.poll(() => page.getByRole('menuitem').filter({ hasText: 'Codex Turbo' }).count(), { timeout: 10_000 }).toBe(1)
    await page.getByRole('menuitem').filter({ hasText: 'Codex Turbo' }).click()
    await expect.poll(() => modelTrigger.innerText(), { timeout: 10_000 }).toContain('Codex Turbo')

    const effortTrigger = page.locator('[data-harness-effort-select="codex"]')
    await expect.poll(() => effortTrigger.innerText(), { timeout: 10_000 }).toContain('Low')

    // Switch back to Codex Alpha and choose `High` reasoning effort.
    await modelTrigger.click()
    await page.getByRole('menuitem').filter({ hasText: 'Codex Alpha' }).click()
    await expect.poll(() => modelTrigger.innerText(), { timeout: 10_000 }).toContain('Codex Alpha')
    await effortTrigger.click()
    await page.getByRole('menuitem', { name: 'High', exact: true }).click()
    await expect.poll(() => effortTrigger.innerText(), { timeout: 10_000 }).toContain('High')

    // 3. Composer permission preset selection (`Read Only` -> first turn -> `Workspace Write`).
    await page.locator('[aria-label^="Access mode"]').click()
    await page.getByRole('menuitem', { name: 'Read Only', exact: true }).click()
    await expect.poll(
      () => page.locator('[aria-label="Access mode, current: Read Only"]').count(),
      { timeout: 15_000 },
    ).toBe(1)

    const turn1Settled = scaffold.whenTurnSettled(30_000)
    await sendDialogMessage(page, 'Verify initial model, effort, and read-only mode')
    const activeSessionId = await turn1Settled

    // Header badge & sidebar row icon identify Codex cleanly without Standard preset noise.
    const headerBadge = page.locator('[data-harness-header-badge="codex"]')
    await expect.poll(() => headerBadge.innerText(), { timeout: 15_000 }).toBe('Codex')
    await expect.poll(() => page.locator('[data-session-harness-icon="codex"]').count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(1)
    await expect.poll(
      () => page.getByText(/STATE:model=codex-alpha\|effort=high\|mode=read-only/).count(),
      { timeout: 15_000 },
    ).toBe(1)

    const turn1Text = await page.getByText(/SESSION_ID:dialog-native-[\d-]+/).first().innerText()
    const nativeMatch = /SESSION_ID:(dialog-native-[\d-]+)/.exec(turn1Text)
    const initialNativeSessionId = nativeMatch?.[1]
    expect(initialNativeSessionId).toBeDefined()

    // Switch permission preset mid-session to `Workspace Write` via the composer UI.
    await page.locator('[aria-label^="Access mode"]').click()
    await page.getByRole('menuitem', { name: 'Workspace Write', exact: true }).click()
    await expect.poll(
      () => page.locator('[aria-label="Access mode, current: Workspace Write"]').count(),
      { timeout: 15_000 },
    ).toBe(1)

    // 4. Approval card handling in dialog (`Allow once` and `Reject`).
    const approvalAllowSettled = scaffold.whenTurnSettled(30_000)
    await sendDialogMessage(page, 'Run deployment [DIALOG_APPROVAL]')
    const approvalPanel = page.locator('[data-approval-key]')
    await approvalPanel.waitFor({ timeout: 20_000 })
    await expect.poll(
      () => approvalPanel.locator('[data-approval-scroll]').getByText(/deploy-preview\.sh/).count(),
      { timeout: 10_000 },
    ).toBeGreaterThan(0)
    await approvalPanel.getByRole('button', { name: 'Allow once' }).click()
    await approvalAllowSettled
    await expect.poll(() => page.locator('[data-approval-key]').count(), { timeout: 10_000 }).toBe(0)
    await expect.poll(() => page.getByText('APPROVAL_RESULT:allowed:allow-once').count(), { timeout: 15_000 }).toBe(1)

    const approvalRejectSettled = scaffold.whenTurnSettled(30_000)
    await sendDialogMessage(page, 'Run deployment again [DIALOG_APPROVAL]')
    await approvalPanel.waitFor({ timeout: 20_000 })
    await approvalPanel.getByRole('button', { name: 'Reject' }).click()
    await approvalRejectSettled
    await expect.poll(() => page.locator('[data-approval-key]').count(), { timeout: 10_000 }).toBe(0)
    await expect.poll(() => page.getByText('APPROVAL_RESULT:denied').count(), { timeout: 15_000 }).toBe(1)

    // 5A. Choice / Question card handling: Codex `request_user_input` radio option selection (no leaked `_note` step).
    const codexRadioSettled = scaffold.whenTurnSettled(30_000)
    await sendDialogMessage(page, 'Ask target radio [DIALOG_CODEX_CHOICE]')
    const questionPanel = page.locator('[data-question-key]')
    await questionPanel.waitFor({ timeout: 20_000 })
    await questionPanel.getByRole('heading', { name: 'Which deployment target should we use?' }).waitFor({ timeout: 10_000 })
    await questionPanel.getByRole('radio', { name: 'Production', exact: true }).click()
    await questionPanel.getByRole('button', { name: 'Submit', exact: true }).click()
    await codexRadioSettled
    await expect.poll(() => page.locator('[data-question-key]').count(), { timeout: 10_000 }).toBe(0)
    await expect.poll(
      () => page.getByText('CODEX_CHOICE_RESULT:{"action":"accept","content":{"target":"Production"}}').count(),
      { timeout: 15_000 },
    ).toBe(1)

    // 5B. Choice / Question card handling: Codex `request_user_input` custom "Other" free-text input in single-select card.
    const codexCustomSettled = scaffold.whenTurnSettled(30_000)
    await sendDialogMessage(page, 'Ask target custom [DIALOG_CODEX_CHOICE]')
    await questionPanel.waitFor({ timeout: 20_000 })
    await questionPanel.getByRole('heading', { name: 'Which deployment target should we use?' }).waitFor({ timeout: 10_000 })
    await questionPanel.getByRole('radio', { name: 'Staging', exact: true }).click()
    await questionPanel.getByRole('textbox').fill('Canary 10% first')
    await questionPanel.getByRole('button', { name: 'Submit', exact: true }).click()
    await codexCustomSettled
    await expect.poll(() => page.locator('[data-question-key]').count(), { timeout: 10_000 }).toBe(0)
    await expect.poll(
      () => page.getByText('CODEX_CHOICE_RESULT:{"action":"accept","content":{"target":"Canary 10% first"}}').count(),
      { timeout: 15_000 },
    ).toBe(1)

    // 5C. Choice / Question card handling: Multi-question wizard (custom "Other" text + multi-select checkboxes + additive custom).
    const multiChoiceSettled = scaffold.whenTurnSettled(30_000)
    await sendDialogMessage(page, 'Ask stack [DIALOG_MULTI_CHOICE]')
    await questionPanel.waitFor({ timeout: 20_000 })
    await questionPanel.getByRole('heading', { name: 'Pick a frontend framework' }).waitFor({ timeout: 10_000 })
    await questionPanel.getByRole('textbox').fill('Svelte 5')
    await questionPanel.getByRole('button', { name: 'Next', exact: true }).click()
    await questionPanel.getByRole('heading', { name: 'Select telemetry features' }).waitFor({ timeout: 10_000 })
    await questionPanel.getByRole('checkbox', { name: 'Metrics', exact: true }).click()
    await questionPanel.getByRole('checkbox', { name: 'Tracing', exact: true }).click()
    await questionPanel.getByRole('textbox').fill('Logs')
    await questionPanel.getByRole('button', { name: 'Submit', exact: true }).click()
    await multiChoiceSettled
    await expect.poll(() => page.locator('[data-question-key]').count(), { timeout: 10_000 }).toBe(0)
    await expect.poll(
      () => page.getByText('MULTI_CHOICE_RESULT:{"action":"accept","content":{"question_0_custom":"Svelte 5","question_1_custom":"Logs","question_1":["Metrics","Tracing"]}}').count(),
      { timeout: 15_000 },
    ).toBe(1)

    // 6. Dormant driver subprocess release + browser page reload -> transparent cold `session/resume` in dialog.
    await scaffold.ctx.harnessRuntime.closeDriverSession(brandString<SessionId>(activeSessionId))
    await page.reload({ waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await expect.poll(() => page.locator('[data-harness-header-badge="codex"]').innerText(), { timeout: 20_000 }).toBe('Codex')
    await expect.poll(() => page.locator('[data-harness-model-select="codex"]').innerText(), { timeout: 20_000 }).toContain('Codex Alpha')

    const resumedSettled = scaffold.whenTurnSettled(30_000)
    await sendDialogMessage(page, 'Continue after page reload')
    await resumedSettled
    await expect.poll(
      () => page.getByText(`SESSION_ID:${initialNativeSessionId!} STATE:model=codex-alpha|effort=high|mode=workspace-write`).count(),
      { timeout: 15_000 },
    ).toBe(1)

    expect(tripwire.pageErrors).toEqual([])
  }, 180_000)
})
