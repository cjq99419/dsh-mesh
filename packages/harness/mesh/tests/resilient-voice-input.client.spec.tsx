// @vitest-environment jsdom
/**
 * Client component tests for ResilientVoiceInput:
 * - Window blur (popups/webpages/videos) preserves active recording.
 * - Page hidden auto-flushes and transcribes spoken audio instead of discarding.
 * - Incremental pause segments transcribe in strict FIFO order into the draft.
 * - Mid-recording draft edits preserve uninserted transcripts for explicit insertion.
 * - Unexpected microphone interruption still saves captured speech.
 */

import { useSyncExternalStore } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createSnapshotStore, type SnapshotSelectorHook, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TokenSpan } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { ResilientVoiceInput, type ResilientVoiceInputProps } from '../src/client/ResilientVoiceInput.tsx'
import {
  RecordingError,
  type SpeechSegment,
  type VoiceCapture,
  type VoiceCaptureCallbacks,
} from '../src/client/voice-audio.ts'
import type { SpeechReadiness, SpeechTranscript, SpeechTranscriptionRequest } from '../src/client/voice-types.ts'
import { zh, type MeshLocaleKey } from '../src/client/locales.ts'

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function makeTranslate(dict: Readonly<Record<MeshLocaleKey, string>>) {
  return (key: string, params?: Record<string, unknown>): string => {
    const template = dict[key as MeshLocaleKey] ?? key
    if (!params) return template
    return template.replace(/\{(\w+)\}/gu, (_match, name: string) => {
      const value = params[name]
      return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
    })
  }
}

function bindSelector<T>(source: HostObservable<T>): SnapshotSelectorHook<T> {
  const subscribe = (listener: () => void): (() => void) => source.subscribe(listener)
  const getSnapshot = (): T => source.getSnapshot()
  function useBound(): T
  function useBound<S>(selector: (value: T) => S, equal?: (left: S, right: S) => boolean): S
  function useBound<S>(selector?: (value: T) => S): T | S {
    const value = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    return selector ? selector(value) : value
  }
  return useBound
}

function makeSegment(durationSeconds = 1.5, hadSpeech = true): SpeechSegment {
  const samples = new Float32Array(Math.floor(16_000 * durationSeconds))
  samples.fill(0.2)
  return { samples, durationSeconds, hadSpeech }
}

interface MockCaptureHandle {
  readonly capture: VoiceCapture
  readonly start: ReturnType<typeof vi.fn>
  readonly stop: ReturnType<typeof vi.fn>
  readonly dispose: ReturnType<typeof vi.fn>
  emitSegment(segment?: SpeechSegment): void
  interrupt(tail?: SpeechSegment | null): void
}

function createMockCapture(tailOnStop: SpeechSegment | null = null): MockCaptureHandle {
  let callbacks: VoiceCaptureCallbacks | undefined
  const start = vi.fn(async (next: VoiceCaptureCallbacks) => {
    callbacks = next
  })
  const stop = vi.fn(async () => tailOnStop)
  const dispose = vi.fn(async () => {})
  return {
    capture: {
      start,
      amplitude: () => 0.1,
      stop,
      dispose,
    },
    start,
    stop,
    dispose,
    emitSegment: (segment = makeSegment()) => {
      callbacks?.onSegment(segment)
    },
    interrupt: (tail = null) => {
      callbacks?.onInterrupted(new RecordingError('interrupted'), tail)
    },
  }
}

function mountFixture(options?: {
  tailOnStop?: SpeechSegment | null
  readiness?: SnapshotStore<SpeechReadiness>
}) {
  const mockCapture = createMockCapture(options?.tailOnStop ?? null)
  let draftText = ''
  let draftRev = 1

  const inputActions = {
    notify: vi.fn(),
    insertQuote: () => false,
    captureInsertion: vi.fn((): TokenSpan => ({ start: draftText.length, end: draftText.length, draftRev })),
    insertText: vi.fn((text: string, span: TokenSpan): boolean => {
      if (span.draftRev !== draftRev) return false
      draftText = `${draftText.slice(0, span.start)}${text}${draftText.slice(span.end)}`
      draftRev += 1
      return true
    }),
    setDraft: vi.fn(),
    persistDraft: vi.fn(),
    addAttachments: vi.fn(() => true),
    removeAttachment: vi.fn(),
    pruneAttachments: vi.fn(),
    submit: vi.fn(),
  }

  const readiness = options?.readiness ?? createSnapshotStore<SpeechReadiness>({
    connected: true,
    error: null,
    catalog: {
      providers: [
        {
          id: 'deepseek-asr',
          name: 'DeepSeek',
          location: 'cloud',
          languages: ['auto'],
          preparation: { phase: 'ready' },
        },
        {
          id: 'sensevoice-local',
          name: 'SenseVoiceSmall',
          location: 'host-local',
          languages: ['auto', 'zh', 'en'],
          preparation: { phase: 'ready' },
        },
      ],
      selection: { mode: 'auto', providerId: 'deepseek-asr', language: 'auto' },
      maxAudioBytes: 4 * 1024 * 1024,
      maxDurationSeconds: 120,
    },
  })

  const transcribe = vi.fn<(request: SpeechTranscriptionRequest, signal: AbortSignal) => Promise<RemoteResult<SpeechTranscript>>>(
    async () => ({ ok: true, value: { text: '测试语音', audioSeconds: 1.5, inferenceSeconds: 0.3 } }),
  )
  const configure = vi.fn(async () => {})
  const openSettings = vi.fn()
  const signIn = vi.fn()
  const onActiveChange = vi.fn()

  const props: ResilientVoiceInputProps = {
    sessionId: 'session-1' as SessionId,
    inputActions,
    locked: false,
    onActiveChange,
    openSettings,
    createCapture: () => mockCapture.capture,
    transcribe,
    configure,
    signIn,
    useSpeechReadiness: bindSelector(readiness),
    usePluginNavigation: bindSelector(createSnapshotStore(true)),
    useAccountSignIn: bindSelector(createSnapshotStore(true)),
    t: makeTranslate(zh),
  }

  const view = render(<ResilientVoiceInput {...props} />)
  return {
    props,
    view,
    mockCapture,
    inputActions,
    readiness,
    transcribe,
    configure,
    getDraft: () => draftText,
    bumpExternalDraft: (extra: string) => {
      draftText += extra
      draftRev += 1
    },
  }
}

async function startRecording(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: zh['voice.start'] }))
  await screen.findByRole('button', { name: zh['voice.stop'] })
}

describe('ResilientVoiceInput', () => {
  it('keeps recording across window blur (popups/webpages/videos) and transcribes normally on stop', async () => {
    const b = mountFixture({ tailOnStop: makeSegment() })
    b.transcribe.mockResolvedValueOnce({ ok: true, value: { text: '弹窗后继续说完的一段话', audioSeconds: 2, inferenceSeconds: 0.3 } })

    await startRecording()
    fireEvent.blur(window)
    fireEvent.blur(window)

    // Still recording: stop button and waveform remain active, capture not disposed.
    expect(screen.getByRole('button', { name: zh['voice.stop'] })).toBeTruthy()
    expect(b.mockCapture.dispose).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: zh['voice.stop'] }))
    await waitFor(() => {
      expect(b.getDraft()).toBe('弹窗后继续说完的一段话')
    })
    expect(screen.getByRole('button', { name: zh['voice.start'] })).toBeTruthy()
  })

  it('auto-stops and transcribes remaining speech when the page becomes hidden instead of discarding it', async () => {
    const b = mountFixture({ tailOnStop: makeSegment() })
    b.transcribe.mockResolvedValueOnce({ ok: true, value: { text: '切走标签页前说的内容', audioSeconds: 2, inferenceSeconds: 0.4 } })

    await startRecording()
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    try {
      fireEvent(document, new Event('visibilitychange'))
    } finally {
      delete (document as { hidden?: boolean }).hidden
    }

    await waitFor(() => {
      expect(b.getDraft()).toBe('切走标签页前说的内容')
    })
    expect(b.mockCapture.stop).toHaveBeenCalledWith(true)
    expect(b.transcribe).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: zh['voice.start'] })).toBeTruthy()
  })

  it('transcribes pause-delimited segments incrementally in FIFO order while recording continues', async () => {
    const b = mountFixture({ tailOnStop: makeSegment() })
    const seg1 = Promise.withResolvers<RemoteResult<SpeechTranscript>>()
    const seg2 = Promise.withResolvers<RemoteResult<SpeechTranscript>>()
    const seg3 = Promise.withResolvers<RemoteResult<SpeechTranscript>>()
    b.transcribe
      .mockReturnValueOnce(seg1.promise)
      .mockReturnValueOnce(seg2.promise)
      .mockReturnValueOnce(seg3.promise)

    await startRecording()

    // Emit two pause-delimited segments back-to-back while recording stays open.
    act(() => {
      b.mockCapture.emitSegment(makeSegment())
      b.mockCapture.emitSegment(makeSegment())
    })

    // FIFO queue sends only segment 1 first.
    expect(b.transcribe).toHaveBeenCalledTimes(1)
    expect(screen.getByText(zh['voice.liveTranscribing'])).toBeTruthy()

    await act(async () => {
      seg1.resolve({ ok: true, value: { text: '第一句话，', audioSeconds: 1.5, inferenceSeconds: 0.2 } })
    })
    await waitFor(() => {
      expect(b.getDraft()).toBe('第一句话，')
      expect(b.transcribe).toHaveBeenCalledTimes(2)
    })

    await act(async () => {
      seg2.resolve({ ok: true, value: { text: '第二句话。', audioSeconds: 1.5, inferenceSeconds: 0.2 } })
    })
    await waitFor(() => {
      expect(b.getDraft()).toBe('第一句话，第二句话。')
    })
    expect(screen.getByText('已写入 2 段')).toBeTruthy()

    // Stop flushes trailing segment 3.
    fireEvent.click(screen.getByRole('button', { name: zh['voice.stop'] }))
    await waitFor(() => {
      expect(b.transcribe).toHaveBeenCalledTimes(3)
    })
    await act(async () => {
      seg3.resolve({ ok: true, value: { text: '最后一句。', audioSeconds: 1.2, inferenceSeconds: 0.2 } })
    })
    await waitFor(() => {
      expect(b.getDraft()).toBe('第一句话，第二句话。最后一句。')
    })
    expect(screen.getByRole('button', { name: zh['voice.start'] })).toBeTruthy()
  })

  it('preserves uninserted segments for manual insertion when the user edits the draft mid-recording', async () => {
    const b = mountFixture({ tailOnStop: makeSegment() })
    b.transcribe
      .mockResolvedValueOnce({ ok: true, value: { text: '第一段。', audioSeconds: 1.5, inferenceSeconds: 0.2 } })
      .mockResolvedValueOnce({ ok: true, value: { text: '第二段。', audioSeconds: 1.5, inferenceSeconds: 0.2 } })

    await startRecording()
    // User types into the draft while recording, bumping draftRev.
    b.bumpExternalDraft('手动输入 ')

    act(() => { b.mockCapture.emitSegment(makeSegment()) })
    await waitFor(() => { expect(b.transcribe).toHaveBeenCalledTimes(1) })

    fireEvent.click(screen.getByRole('button', { name: zh['voice.stop'] }))
    const insertButton = await screen.findByRole('button', { name: zh['voice.insert'] })
    expect(b.getDraft()).toBe('手动输入 ')

    fireEvent.click(insertButton)
    expect(b.getDraft()).toBe('手动输入 第一段。第二段。')
    expect(screen.getByRole('button', { name: zh['voice.start'] })).toBeTruthy()
  })

  it('flushes and saves captured speech when the microphone track disconnects unexpectedly', async () => {
    const b = mountFixture()
    b.transcribe.mockResolvedValueOnce({ ok: true, value: { text: '耳机断开前说的话', audioSeconds: 1.8, inferenceSeconds: 0.3 } })

    await startRecording()
    act(() => {
      b.mockCapture.interrupt(makeSegment(1.8, true))
    })

    await waitFor(() => {
      expect(b.getDraft()).toBe('耳机断开前说的话')
    })
    expect(await screen.findByText(zh['voice.interruptedSaved'])).toBeTruthy()
  })

  it('offers local provider fallback when cloud recognition reports quota exhaustion', async () => {
    const b = mountFixture({ tailOnStop: makeSegment() })
    b.transcribe.mockResolvedValueOnce({
      ok: false,
      error: new RemoteError('speech/transcription-failed', 'quota', { reason: 'quota', code: 'quota-exceeded' }),
    })

    await startRecording()
    fireEvent.click(screen.getByRole('button', { name: zh['voice.stop'] }))

    const useLocal = await screen.findByRole('button', { name: zh['voice.useLocal'] })
    fireEvent.click(useLocal)
    expect(b.configure).toHaveBeenCalledWith({ providerId: 'sensevoice-local' })
  })

  it('cancels recording on explicit Cancel click or Escape without transcribing', async () => {
    const b = mountFixture({ tailOnStop: makeSegment() })

    await startRecording()
    fireEvent.keyDown(document, { key: 'Escape' })
    await screen.findByRole('button', { name: zh['voice.start'] })
    expect(b.mockCapture.dispose).toHaveBeenCalledOnce()
    expect(b.transcribe).not.toHaveBeenCalled()
  })
})
