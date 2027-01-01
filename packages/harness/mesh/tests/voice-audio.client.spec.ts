/**
 * Unit tests for continuous PCM resampling, WAV encoding, VAD pause segmentation,
 * incremental text joining, and speech remote validation.
 */

import { describe, expect, it } from 'vitest'
import {
  audioBase64,
  computeSegmentLimits,
  encodeWave,
  joinSegmentText,
  resampleTo16kHz,
  TARGET_SAMPLE_RATE,
  VoiceSegmenter,
} from '../src/client/voice-audio.ts'
import {
  canRecord,
  extractSpeechFailureCode,
  resolveSpeechRemote,
  voiceGuidance,
  type SpeechCatalog,
} from '../src/client/voice-types.ts'

function toneFrame(sampleRate: number, durationMs: number, amplitude: number): Float32Array {
  const length = Math.floor((sampleRate * durationMs) / 1000)
  const out = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    out[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude
  }
  return out
}

function silenceFrame(sampleRate: number, durationMs: number, noise = 0.001): Float32Array {
  const length = Math.floor((sampleRate * durationMs) / 1000)
  const out = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    out[i] = (i % 2 === 0 ? 1 : -1) * noise
  }
  return out
}

describe('voice-audio utilities', () => {
  it('resamples 48 kHz and 44.1 kHz PCM cleanly to 16 kHz', () => {
    const at48k = toneFrame(48_000, 100, 0.5)
    const down48 = resampleTo16kHz(at48k, 48_000)
    expect(down48.length).toBe(1600)

    const at44k = toneFrame(44_100, 100, 0.5)
    const down44 = resampleTo16kHz(at44k, 44_100)
    expect(down44.length).toBe(1600)

    const at16k = toneFrame(16_000, 50, 0.3)
    const copy16 = resampleTo16kHz(at16k, 16_000)
    expect(copy16.length).toBe(at16k.length)
    expect(copy16).not.toBe(at16k)
  })

  it('encodes canonical 16 kHz mono PCM16 WAV headers and base64', () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1.5, -1.5])
    const wav = encodeWave(samples)
    expect(wav.byteLength).toBe(44 + samples.length * 2)
    const view = new DataView(wav.buffer)
    expect(String.fromCharCode(...wav.subarray(0, 4))).toBe('RIFF')
    expect(String.fromCharCode(...wav.subarray(8, 12))).toBe('WAVE')
    expect(view.getUint16(20, true)).toBe(1) // PCM
    expect(view.getUint16(22, true)).toBe(1) // mono
    expect(view.getUint32(24, true)).toBe(TARGET_SAMPLE_RATE)
    expect(view.getUint16(34, true)).toBe(16) // 16-bit
    expect(view.getInt16(44 + 6, true)).toBe(32767)
    expect(view.getInt16(44 + 8, true)).toBe(-32768)
    expect(audioBase64(wav).length).toBeGreaterThan(0)
  })

  it('joins CJK and English incremental segments naturally', () => {
    expect(joinSegmentText('', '你好，世界。')).toBe('你好，世界。')
    expect(joinSegmentText('你好，世界。', '我们来修这个 bug')).toBe('我们来修这个 bug')
    expect(joinSegmentText('Hello world.', 'Next sentence')).toBe(' Next sentence')
    expect(joinSegmentText('Hello world ', 'Next sentence')).toBe('Next sentence')
    expect(joinSegmentText('修复', 'TypeScript 问题')).toBe('TypeScript 问题')
    expect(joinSegmentText('fix', '这个问题')).toBe('这个问题')
    expect(joinSegmentText('abc', '   ')).toBe('')
  })

  it('derives safe soft and hard segment ceilings from Host limits', () => {
    const normal = computeSegmentLimits(120, 4 * 1024 * 1024)
    expect(normal.softMaxSegmentMs).toBe(25_000)
    expect(normal.hardMaxSegmentMs).toBe(45_000)

    const tight = computeSegmentLimits(15, 640_000)
    expect(tight.hardMaxSegmentMs).toBeLessThanOrEqual(12_000)
    expect(tight.softMaxSegmentMs).toBeLessThan(tight.hardMaxSegmentMs)
  })
})

describe('VoiceSegmenter', () => {
  it('ignores ambient silence and emits a trimmed segment after a natural pause', () => {
    const segmenter = new VoiceSegmenter({
      minSpeechMs: 400,
      minSegmentMs: 1000,
      silenceFlushMs: 1000,
      preRollMs: 200,
      trailingPaddingMs: 200,
    })

    // 600ms of ambient noise should not trigger emission.
    for (let i = 0; i < 6; i++) {
      expect(segmenter.push(silenceFrame(16_000, 100), 16_000)).toBeNull()
    }

    // 800ms of speech.
    for (let i = 0; i < 8; i++) {
      expect(segmenter.push(toneFrame(16_000, 100, 0.25), 16_000)).toBeNull()
    }

    // 900ms of silence is still under silenceFlushMs (1000ms).
    for (let i = 0; i < 9; i++) {
      expect(segmenter.push(silenceFrame(16_000, 100), 16_000)).toBeNull()
    }

    // Reaching 1000ms of silence emits the segment with pre-roll + speech + trailing padding.
    const emitted = segmenter.push(silenceFrame(16_000, 100), 16_000)
    expect(emitted).not.toBeNull()
    expect(emitted!.hadSpeech).toBe(true)
    // Pre-roll (~200-300ms) + 800ms speech + 200ms padding ≈ 1.2s–1.3s (much shorter than 2.0s untrimmed).
    expect(emitted!.durationSeconds).toBeGreaterThanOrEqual(1.1)
    expect(emitted!.durationSeconds).toBeLessThanOrEqual(1.4)
  })

  it('force-emits long uninterrupted speech at the hard ceiling without dropping audio', () => {
    const segmenter = new VoiceSegmenter({
      softMaxSegmentMs: 2000,
      hardMaxSegmentMs: 3000,
    })
    const emitted: number[] = []
    for (let i = 0; i < 65; i++) {
      const seg = segmenter.push(toneFrame(16_000, 100, 0.2), 16_000)
      if (seg !== null) emitted.push(seg.durationSeconds)
    }
    expect(emitted.length).toBe(2)
    expect(emitted[0]).toBeGreaterThanOrEqual(2.9)
    expect(emitted[1]).toBeGreaterThanOrEqual(2.9)
    const tail = segmenter.flush(false)
    expect(tail).not.toBeNull()
    expect(tail!.hadSpeech).toBe(true)
  })

  it('flushes buffered speech on stop or interruption and skips pure silence when includeSilent is false', () => {
    const segmenter = new VoiceSegmenter()
    segmenter.push(silenceFrame(16_000, 200), 16_000)
    expect(segmenter.flush(false)).toBeNull()

    segmenter.push(silenceFrame(16_000, 200), 16_000)
    const silent = segmenter.flush(true)
    expect(silent).not.toBeNull()
    expect(silent!.hadSpeech).toBe(false)

    segmenter.push(toneFrame(16_000, 300, 0.2), 16_000)
    const speech = segmenter.flush(false)
    expect(speech).not.toBeNull()
    expect(speech!.hadSpeech).toBe(true)

    // Quiet microphones below VAD threshold still retain full un-emitted audio on stop.
    for (let i = 0; i < 20; i++) {
      segmenter.push(toneFrame(16_000, 100, 0.004), 16_000)
    }
    const quiet = segmenter.flush(true)
    expect(quiet).not.toBeNull()
    expect(quiet!.durationSeconds).toBeCloseTo(2.0, 1)
  })
})

describe('voice-types helpers', () => {
  it('validates remote.speech namespace shape and failure codes', () => {
    expect(resolveSpeechRemote({})).toBeUndefined()
    expect(resolveSpeechRemote({ speech: { follow: () => {} } })).toBeUndefined()
    const valid = resolveSpeechRemote({
      speech: {
        follow: () => ({}),
        transcribe: async () => ({ ok: true, value: { text: '', audioSeconds: 0, inferenceSeconds: 0 } }),
        configure: async () => ({ ok: true, value: undefined }),
      },
    })
    expect(valid).toBeDefined()
    expect(extractSpeechFailureCode({ code: 'quota-exceeded' })).toBe('quota-exceeded')
    expect(extractSpeechFailureCode({ code: 'unknown-code' })).toBeUndefined()
  })

  it('computes guidance and recordability from the speech catalog', () => {
    const catalog: SpeechCatalog = {
      providers: [
        { id: 'deepseek-asr', name: 'DeepSeek', location: 'cloud', languages: ['auto'], preparation: { phase: 'unavailable' } },
        { id: 'sensevoice-local', name: 'SenseVoice', location: 'host-local', languages: ['auto', 'zh'], preparation: { phase: 'unprepared' } },
      ],
      selection: { mode: 'auto', providerId: 'sensevoice-local', language: 'auto' },
      maxAudioBytes: 4 * 1024 * 1024,
      maxDurationSeconds: 120,
    }
    expect(canRecord(catalog.providers[0])).toBe(false)
    expect(voiceGuidance(catalog, true)).toBe('install-or-sign-in')
    expect(voiceGuidance(catalog, false)).toBe('unavailable')
  })
})
