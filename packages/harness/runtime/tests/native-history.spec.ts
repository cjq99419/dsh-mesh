/** Keyless replay of ACP history into Mesh Session events. */
import { expect, it } from 'vitest'
import { nativeEvents } from '../src/native-history.ts'

it('masks credentials before publishing text', () => {
  const events = nativeEvents('codex', [{ user: 'token=abc', assistant: 'Bearer abcdefg' }], 0)
  expect(JSON.stringify(events)).not.toContain('abc')
  expect(JSON.stringify(events)).toContain('[redacted]')
})

it('appends only new exchanges with contiguous turn numbers and stable replay checks', () => {
  const turns = [{ user: 'first', assistant: 'one' }, { user: 'second', assistant: 'two' }]
  expect(nativeEvents('codex', turns, 2)).toEqual([])
  const events = nativeEvents('codex', turns, 1)
  expect(events[0]).toEqual(['turn/start', { turn: 2 }])
  expect(events.map(([type]) => type)).toMatchInlineSnapshot(`
    [
      "turn/start",
      "step/start",
      "user/message",
      "assistant/message",
      "step/end",
      "turn/end",
    ]
  `)
})

it('normalizes local file:// Markdown links in imported assistant replies', () => {
  const events = nativeEvents('antigravity', [{
    user: 'show frame',
    assistant: 'Frame: [第一镜.png](file:///Users/example/Desktop/第一镜.png)',
  }], 0)
  const assistant = events.find(([type]) => type === 'assistant/message')
  expect(JSON.stringify(assistant)).toContain('[第一镜.png](</Users/example/Desktop/第一镜.png>)')
})
