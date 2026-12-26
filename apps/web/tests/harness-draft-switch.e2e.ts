// Web e2e scenario: switching the agent harness on a blank Session's hero
// keeps the composer's typed draft and pasted image in the replacement Session.
// Zero model calls: the scenario never submits.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const MODE = webSnapshotMode()
const PNG = fileURLToPath(new URL('../../../snapshots/session/read-image/workspace/red.png', import.meta.url))
const DRAFT_TEXT = 'draft text that survives the harness switch'

/** The composer's pending-attachment rail, present only while it holds items. */
const RAIL = '[role="group"][aria-label="Pending attachments"]'

/**
 * Paste one real PNG into the composer through a genuine clipboard event.
 * @param page - page holding the composer.
 * @param bytes - PNG bytes.
 */
async function pasteImage(page: Page, bytes: Uint8Array): Promise<void> {
  await page.locator('[data-composer-input]').first().evaluate((surface, data) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([new Uint8Array(data)], 'draft.png', { type: 'image/png' }))
    surface.dispatchEvent(new ClipboardEvent('paste', {
      clipboardData: transfer, bubbles: true, cancelable: true,
    }))
  }, [...bytes])
}

describe.skipIf(MODE === 'record')('web e2e: draft across a harness switch', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    try {
      await page.locator('[data-harness-onboarding-skip]').click({ timeout: 5_000 })
    } catch (_onboardingAbsent: unknown) {
      // This profile already completed harness onboarding before the page loaded.
    }
    await connectFreshWorkspace(page, scaffold.workspaceCwd, 'harness-draft')
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('keeps the pasted image and typed draft when the harness changes', async () => {
    onTestFailed(() => saveFailureShot(page, 'harness-draft-switch'))
    await pasteImage(page, await readFile(PNG))
    await expect.poll(() => page.locator(`${RAIL} img`).count(), { timeout: 15_000 }).toBe(1)
    await page.locator('[data-composer-input]').first().click()
    await page.keyboard.type(DRAFT_TEXT, { delay: 5 })
    await expect.poll(() => page.locator(RAIL).locator('img').count(), { timeout: 10_000 }).toBe(1)
    const before = await page.evaluate(() => localStorage.getItem('dsh.sessions.current'))

    await page.locator('[data-harness-chip]').click()
    await page.getByRole('menuitem', { name: 'Codex', exact: true }).click()
    await expect.poll(
      () => page.locator('[data-harness-chip]').getAttribute('data-harness-id'),
      { timeout: 30_000 },
    ).toBe('codex')
    await expect.poll(() => page.evaluate(() => localStorage.getItem('dsh.sessions.current'))).not.toBe(before)
    await expect.poll(() => page.locator(`${RAIL} img`).count(), { timeout: 15_000 }).toBe(1)
    await expect.poll(
      () => page.locator('[data-composer-input]').first().innerText(),
      { timeout: 10_000 },
    ).toContain(DRAFT_TEXT)
    expect(tripwire.pageErrors).toEqual([])
  })
})
