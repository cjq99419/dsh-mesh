/** Replay one external ACP turn through the Web profile and compare its persisted Session. */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { fixtureContext, normalizeSessionSnapshots } from '@deepseek-ai/dsh-session-snapshot'
import { fixtureUserPrompts, launchWebScaffold, normalizeWebSessionVolatiles, rawSessionLog,
  readPersistedEvents, recordFixture, webSnapshotMode } from './scaffold.ts'
import { REPO_ROOT } from './support.ts'

it.skipIf(process.platform === 'win32')('replays the Mesh ACP tool turn through Web', async () => {
  const scaffold = await launchWebScaffold({})
  try {
    const { ctx, workspaceCwd } = scaffold
    const fixture = join(REPO_ROOT, 'snapshots/web/harness-acp/session.v4.jsonl')
    const peer = join(workspaceCwd, 'fixture-acp')
    const script = await readFile(join(REPO_ROOT, 'packages/harness/acp-client/tests/peer.mjs'), 'utf8')
    await writeFile(peer, '#!/usr/bin/env node\n' + script, { mode: 0o700 })
    const trace = join(workspaceCwd, 'acp-requests')
    const status = await ctx.harnessRuntime.saveConfig({ harness: 'codex', executablePath: peer, extraEnv: { ACP_TRACE: trace } })
    expect(status.status).toBe('ready')
    const sessionId = brandString<SessionId>('mesh-acp-recording')
    const handle = await ctx.agents.create({ factory: 'codex', sessionId, meta: { cwd: workspaceCwd },
      agentOptions: { provider: 'codex', model: 'second' } })
    try {
      const { agent } = handle
      const prompt = fixtureUserPrompts(await readFile(fixture, 'utf8'))[0]!
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] }))
      await agent.whenIdle()
      await ctx.sessions.flush(agent.session)
      const requests = await readFile(trace, 'utf8')
      expect(requests.includes('"name":"dshm"')).toBe(true)
      expect(requests.includes('"name":"DSH_SESSION_ID","value":"' + sessionId + '"')).toBe(true)
      expect(requests.includes('"name":"DSH_MESH_TOKEN"')).toBe(true)
      expect(requests.includes('dshm guide')).toBe(true)
      const events = await readPersistedEvents(scaffold, sessionId)
      expect(events).toEqual(agent.session.snapshotEvents())
      expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
      expect(events.some(event => event.type === 'tool/result')).toBe(true)
      if (webSnapshotMode() === 'refresh') await recordFixture(scaffold, sessionId, fixture)
      const expected = await readFile(fixture, 'utf8')
      const actual = normalizeWebSessionVolatiles(rawSessionLog(agent.session), workspaceCwd)
      expect(normalizeSessionSnapshots([actual], { sessionIds: [sessionId], cwd: workspaceCwd }))
        .toEqual(normalizeSessionSnapshots([expected], fixtureContext(expected)))
    } finally {
      await handle.dispose()
    }
  } finally {
    await scaffold.close()
  }
})
