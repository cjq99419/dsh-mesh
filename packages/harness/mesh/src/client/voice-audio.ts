/**
 * Continuous Web Audio PCM capture, energy-based VAD pause segmentation, and
 * 16 kHz PCM16 WAV encoding for resilient incremental voice dictation.
 *
 * @module @deepseek-ai/dsh-harness-mesh/client/voice-audio
 */

/** Target sample rate expected by the Host speech controller. */
export const TARGET_SAMPLE_RATE = 16_000

/** Persisted localStorage key shared with the upstream microphone picker in settings. */
const MICROPHONE_STORAGE_KEY = 'dsh.voice-input.microphone'

/** Capture error kinds localized by the voice toolbar. */
export type RecordingErrorKind = 'unavailable' | 'permission' | 'empty' | 'cancelled' | 'interrupted' | 'deviceMissing'

/** Capture failure carrying a localized error kind. */
export class RecordingError extends Error {
  constructor(readonly kind: RecordingErrorKind) {
    super(kind)
    this.name = 'RecordingError'
  }
}

/** Tuning parameters for pause-triggered incremental speech segmentation. */
export interface SegmenterOptions {
  /** Minimum active speech duration (ms) before a silence pause triggers emission. */
  readonly minSpeechMs?: number
  /** Minimum total segment duration (ms) before a normal pause triggers emission. */
  readonly minSegmentMs?: number
  /** Continuous silence duration (ms) required to emit a completed speech segment. */
  readonly silenceFlushMs?: number
  /** Shorter silence pause (ms) accepted once a segment passes the soft ceiling. */
  readonly softCeilingSilenceMs?: number
  /** Duration (ms) after which a brief breath pause flushes the segment. */
  readonly softMaxSegmentMs?: number
  /** Hard maximum duration (ms) before force-emitting a segment. */
  readonly hardMaxSegmentMs?: number
  /** Pre-roll audio (ms) retained before speech onset so initial consonants stay intact. */
  readonly preRollMs?: number
  /** Trailing silence (ms) kept at the end of an emitted segment for clean ASR endpointing. */
  readonly trailingPaddingMs?: number
}

/** Emitted 16 kHz mono PCM segment ready for WAV encoding and transcription. */
export interface SpeechSegment {
  readonly samples: Float32Array
  readonly durationSeconds: number
  readonly hadSpeech: boolean
}

/** Live microphone capture interface consumed by the voice toolbar. */
export interface VoiceCapture {
  /** Start microphone capture and emit completed pause-delimited segments. */
  start(callbacks: VoiceCaptureCallbacks): Promise<void>
  /** Read current microphone RMS amplitude in [0, 1] for waveform visualization. */
  amplitude(): number
  /** Stop capture and return any remaining un-emitted audio segment. */
  stop(includeSilent: boolean): Promise<SpeechSegment | null>
  /** Release microphone tracks and AudioContext idempotently. */
  dispose(): Promise<void>
}

/** Lifecycle callbacks delivered by an active {@link VoiceCapture}. */
export interface VoiceCaptureCallbacks {
  /** Called whenever a completed pause or ceiling segment is ready for transcription. */
  readonly onSegment: (segment: SpeechSegment) => void
  /** Called on unexpected track or audio pipeline loss, carrying any captured tail segment. */
  readonly onInterrupted: (error: RecordingError, tailSegment: SpeechSegment | null) => void
}

/**
 * Downsample or resample mono PCM samples to 16 kHz using boxcar area averaging
 * when downsampling and linear interpolation when upsampling.
 * @param input - Mono floating-point samples at `inputSampleRate`.
 * @param inputSampleRate - Source sample rate in Hz.
 * @returns Resampled 16 kHz mono Float32Array.
 */
export function resampleTo16kHz(input: Float32Array, inputSampleRate: number): Float32Array {
  if (input.length === 0) return new Float32Array(0)
  if (inputSampleRate === TARGET_SAMPLE_RATE) return input.slice()
  const ratio = inputSampleRate / TARGET_SAMPLE_RATE
  const outputLength = Math.max(1, Math.floor(input.length / ratio))
  const output = new Float32Array(outputLength)
  if (ratio > 1) {
    for (let i = 0; i < outputLength; i++) {
      const start = Math.floor(i * ratio)
      const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)))
      let sum = 0
      for (let j = start; j < end; j++) sum += input[j] ?? 0
      output[i] = sum / (end - start)
    }
    return output
  }
  for (let i = 0; i < outputLength; i++) {
    const position = i * ratio
    const low = Math.floor(position)
    const high = Math.min(input.length - 1, low + 1)
    const weight = position - low
    output[i] = (input[low] ?? 0) * (1 - weight) + (input[high] ?? 0) * weight
  }
  return output
}

/**
 * Encode 16 kHz mono floating-point samples as a canonical little-endian PCM16 WAV buffer.
 * @param samples - 16 kHz mono PCM samples in [-1, 1].
 * @returns Complete WAV byte buffer accepted by the Host speech API.
 */
export function encodeWave(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(bytes.buffer)
  const writeAscii = (offset: number, value: string): void => {
    for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i)
  }
  writeAscii(0, 'RIFF')
  view.setUint32(4, bytes.length - 8, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, TARGET_SAMPLE_RATE, true)
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  for (let i = 0; i < samples.length; i++) {
    const raw = samples[i] ?? 0
    const clamped = Math.max(-1, Math.min(1, raw))
    view.setInt16(44 + i * 2, Math.round(clamped * (clamped < 0 ? 32768 : 32767)), true)
  }
  return bytes
}

/**
 * Encode binary WAV bytes as base64 without a data URL prefix.
 * @param bytes - Complete WAV bytes.
 * @returns Base64-encoded string.
 */
export function audioBase64(bytes: Uint8Array): string {
  let text = ''
  for (let i = 0; i < bytes.length; i += 8192) {
    text += String.fromCharCode(...bytes.subarray(i, i + 8192))
  }
  return btoa(text)
}

/**
 * Join a newly transcribed incremental segment onto previously committed text
 * without inserting awkward spaces between CJK characters.
 * @param previousTail - Previously committed text (or its trailing characters).
 * @param nextText - Newly transcribed segment text.
 * @returns Text slice to insert at the active caret, or empty string when blank.
 */
export function joinSegmentText(previousTail: string, nextText: string): string {
  const trimmed = nextText.trim()
  if (trimmed === '') return ''
  if (previousTail === '' || /\s$/u.test(previousTail)) return trimmed
  if (/[A-Za-z0-9.,!?;:]$/u.test(previousTail) && /^[A-Za-z0-9]/u.test(trimmed)) {
    return ` ${trimmed}`
  }
  return trimmed
}

/**
 * Compute safe segmenter duration limits derived from the Host catalog's audio limits.
 * @param maxDurationSeconds - Host maximum duration per transcription request.
 * @param maxAudioBytes - Host maximum WAV byte size per transcription request.
 * @returns Soft and hard segment ceilings safely below Host limits.
 */
export function computeSegmentLimits(
  maxDurationSeconds: number,
  maxAudioBytes: number,
): { readonly softMaxSegmentMs: number; readonly hardMaxSegmentMs: number } {
  const bytesDurationSeconds = Math.max(1, Math.floor((Math.max(46, maxAudioBytes) - 44) / (TARGET_SAMPLE_RATE * 2)))
  const effectiveMaxSeconds = Math.max(5, Math.min(maxDurationSeconds, bytesDurationSeconds))
  const hardSeconds = Math.min(45, Math.max(5, effectiveMaxSeconds - 3))
  const softSeconds = Math.min(25, Math.max(4, Math.floor(hardSeconds * 0.6)))
  return {
    softMaxSegmentMs: softSeconds * 1000,
    hardMaxSegmentMs: hardSeconds * 1000,
  }
}

function frameRms(samples: Float32Array): number {
  if (samples.length === 0) return 0
  let sum = 0
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i] ?? 0
    sum += sample * sample
  }
  return Math.sqrt(sum / samples.length)
}

function concatSamples(chunks: readonly Float32Array[], maxSamples?: number): Float32Array {
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const length = maxSamples === undefined ? total : Math.min(total, Math.max(0, maxSamples))
  const out = new Float32Array(length)
  let offset = 0
  for (const chunk of chunks) {
    if (offset >= length) break
    const take = Math.min(chunk.length, length - offset)
    out.set(chunk.subarray(0, take), offset)
    offset += take
  }
  return out
}

/**
 * Pure pause-triggered speech segmenter operating on 16 kHz mono PCM frames.
 * Tracks an adaptive noise floor, preserves a pre-roll window before speech onset,
 * emits completed utterances on natural pauses, and splits long monologues before
 * hitting Host request limits.
 */
export class VoiceSegmenter {
  private readonly minSpeechMs: number
  private readonly minSegmentMs: number
  private readonly silenceFlushMs: number
  private readonly softCeilingSilenceMs: number
  private readonly softMaxSegmentMs: number
  private readonly hardMaxSegmentMs: number
  private readonly preRollSamples: number
  private readonly trailingPaddingSamples: number

  private preRoll: Float32Array[] = []
  private preRollCount = 0
  private quietHistory: Float32Array[] = []
  private quietHistoryCount = 0
  private segmentChunks: Float32Array[] = []
  private segmentSampleCount = 0
  private speechMs = 0
  private trailingSilenceMs = 0
  private inSpeech = false
  private noiseFloor = 0.004

  constructor(options: SegmenterOptions = {}) {
    this.minSpeechMs = options.minSpeechMs ?? 400
    this.minSegmentMs = options.minSegmentMs ?? 1500
    this.silenceFlushMs = options.silenceFlushMs ?? 1200
    this.softCeilingSilenceMs = options.softCeilingSilenceMs ?? 300
    this.softMaxSegmentMs = options.softMaxSegmentMs ?? 25_000
    this.hardMaxSegmentMs = options.hardMaxSegmentMs ?? 45_000
    this.preRollSamples = Math.floor(((options.preRollMs ?? 300) / 1000) * TARGET_SAMPLE_RATE)
    this.trailingPaddingSamples = Math.floor(((options.trailingPaddingMs ?? 250) / 1000) * TARGET_SAMPLE_RATE)
  }

  /**
   * Feed one audio frame at `sampleRate` Hz and return any completed speech segment.
   * @param rawSamples - Mono PCM samples captured from the microphone.
   * @param sampleRate - Sample rate of `rawSamples` in Hz.
   * @returns Emitted 16 kHz segment when a pause or duration ceiling is reached, else null.
   */
  push(rawSamples: Float32Array, sampleRate: number): SpeechSegment | null {
    if (rawSamples.length === 0) return null
    const samples = resampleTo16kHz(rawSamples, sampleRate)
    const frameMs = (samples.length / TARGET_SAMPLE_RATE) * 1000
    const rms = frameRms(samples)
    const speechThreshold = Math.max(0.008, this.noiseFloor * 2.2)
    const isSpeech = rms >= speechThreshold

    if (!isSpeech) {
      this.noiseFloor = Math.max(0.002, Math.min(0.02, this.noiseFloor * 0.94 + rms * 0.06))
    }

    if (!this.inSpeech) {
      if (isSpeech) {
        this.inSpeech = true
        this.segmentChunks = [...this.preRoll, samples]
        this.segmentSampleCount = this.preRollCount + samples.length
        this.preRoll = []
        this.preRollCount = 0
        this.quietHistory = []
        this.quietHistoryCount = 0
        this.speechMs = frameMs
        this.trailingSilenceMs = 0
      } else {
        this.pushPreRoll(samples)
        this.pushQuietHistory(samples)
        return null
      }
    } else {
      this.segmentChunks.push(samples)
      this.segmentSampleCount += samples.length
      if (isSpeech) {
        this.speechMs += frameMs
        this.trailingSilenceMs = 0
      } else {
        this.trailingSilenceMs += frameMs
      }
    }

    const segmentMs = (this.segmentSampleCount / TARGET_SAMPLE_RATE) * 1000

    if (segmentMs >= this.hardMaxSegmentMs) {
      return this.takeSegment(false)
    }

    if (
      this.speechMs >= this.minSpeechMs
      && segmentMs >= this.softMaxSegmentMs
      && this.trailingSilenceMs >= this.softCeilingSilenceMs
    ) {
      return this.takeSegment(true)
    }

    if (
      this.speechMs >= this.minSpeechMs
      && segmentMs >= this.minSegmentMs
      && this.trailingSilenceMs >= this.silenceFlushMs
    ) {
      return this.takeSegment(true)
    }

    return null
  }

  /**
   * Flush buffered audio at recording stop, page hide, or device interruption.
   * @param includeSilent - When true, return all retained low-level audio since the last segment even if VAD did not trigger.
   * @returns Remaining 16 kHz segment, or null when nothing usable is buffered.
   */
  flush(includeSilent: boolean): SpeechSegment | null {
    if (this.inSpeech && this.segmentSampleCount > 0) {
      return this.takeSegment(true)
    }
    if (includeSilent && this.quietHistoryCount > 0) {
      const samples = concatSamples(this.quietHistory)
      this.reset()
      return {
        samples,
        durationSeconds: samples.length / TARGET_SAMPLE_RATE,
        hadSpeech: false,
      }
    }
    this.reset()
    return null
  }

  /** Clear all buffered audio and reset speech tracking state. */
  reset(): void {
    this.preRoll = []
    this.preRollCount = 0
    this.quietHistory = []
    this.quietHistoryCount = 0
    this.segmentChunks = []
    this.segmentSampleCount = 0
    this.speechMs = 0
    this.trailingSilenceMs = 0
    this.inSpeech = false
  }

  private pushPreRoll(samples: Float32Array): void {
    this.preRoll.push(samples)
    this.preRollCount += samples.length
    while (this.preRoll.length > 1 && this.preRollCount - (this.preRoll[0]?.length ?? 0) > this.preRollSamples) {
      const dropped = this.preRoll.shift()
      this.preRollCount -= dropped?.length ?? 0
    }
  }

  private pushQuietHistory(samples: Float32Array): void {
    const maxSamples = Math.floor((this.hardMaxSegmentMs / 1000) * TARGET_SAMPLE_RATE)
    this.quietHistory.push(samples)
    this.quietHistoryCount += samples.length
    while (this.quietHistory.length > 1 && this.quietHistoryCount > maxSamples) {
      const dropped = this.quietHistory.shift()
      this.quietHistoryCount -= dropped?.length ?? 0
    }
  }

  private takeSegment(trimTrailingSilence: boolean): SpeechSegment {
    let keepSamples = this.segmentSampleCount
    if (trimTrailingSilence && this.trailingSilenceMs > 0) {
      const silentSamples = Math.floor((this.trailingSilenceMs / 1000) * TARGET_SAMPLE_RATE)
      const trimSamples = Math.max(0, silentSamples - this.trailingPaddingSamples)
      keepSamples = Math.max(1, this.segmentSampleCount - trimSamples)
    }
    const samples = concatSamples(this.segmentChunks, keepSamples)
    const hadSpeech = this.speechMs >= Math.min(200, this.minSpeechMs)
    this.segmentChunks = []
    this.segmentSampleCount = 0
    this.speechMs = 0
    this.trailingSilenceMs = 0
    this.inSpeech = false
    return {
      samples,
      durationSeconds: samples.length / TARGET_SAMPLE_RATE,
      hadSpeech,
    }
  }
}

/**
 * Read the saved microphone device id persisted by the upstream microphone picker.
 * @returns Device id string, or empty string to follow the system default input.
 */
export function readPreferredMicrophoneId(): string {
  if (typeof localStorage === 'undefined') return ''
  let raw: string | null = null
  try { raw = localStorage.getItem(MICROPHONE_STORAGE_KEY) } catch (_storageDenied: unknown) {
    // Restricted storage access falls back to the system default microphone.
  }
  if (raw === null) return ''
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch (_malformedJson: unknown) {
    // Corrupted persisted microphone JSON falls back to the system default microphone.
  }
  if (typeof parsed === 'object' && parsed !== null) {
    const id: unknown = Reflect.get(parsed, 'id')
    if (typeof id === 'string') return id
  }
  return ''
}

const WORKLET_PROCESSOR_NAME = 'dsh-mesh-pcm-capture'
const WORKLET_SOURCE = `
class DshMeshPcmCapture extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length > 0) {
      this.port.postMessage(input[0].slice());
    }
    return true;
  }
}
registerProcessor('${WORKLET_PROCESSOR_NAME}', DshMeshPcmCapture);
`

/**
 * Browser microphone capture using continuous Web Audio PCM extraction (`AudioWorkletNode`
 * with automatic `ScriptProcessorNode` fallback) paired with {@link VoiceSegmenter}.
 */
export class ContinuousRecording implements VoiceCapture {
  private stream: MediaStream | undefined
  private context: AudioContext | undefined
  private source: MediaStreamAudioSourceNode | undefined
  private analyser: AnalyserNode | undefined
  private processorNode: AudioNode | undefined
  private silentGain: GainNode | undefined
  private readonly samples = new Float32Array(256)
  private readonly lifetime = new AbortController()
  private readonly segmenter: VoiceSegmenter
  private disposal: Promise<void> | undefined
  private stopped = false

  constructor(
    private readonly onDispose: () => void,
    private readonly deviceId = '',
    segmenterOptions?: SegmenterOptions,
  ) {
    this.segmenter = new VoiceSegmenter(segmenterOptions)
  }

  /**
   * Acquire the microphone and begin continuous PCM capture with pause-triggered segmentation.
   * @param callbacks - Handlers for completed segments and unexpected capture interruptions.
   */
  async start(callbacks: VoiceCaptureCallbacks): Promise<void> {
    const devices = (navigator as Partial<Navigator>).mediaDevices
    if (!devices || typeof AudioContext === 'undefined') throw new RecordingError('unavailable')

    let stream: MediaStream
    try {
      stream = await devices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          ...(this.deviceId === '' ? {} : { deviceId: { exact: this.deviceId } }),
        },
        video: false,
      })
    } catch (error) {
      if (error instanceof DOMException) {
        if (error.name === 'NotAllowedError') throw new RecordingError('permission')
        if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') {
          throw new RecordingError('deviceMissing')
        }
      }
      throw error
    }

    if (this.isAborted()) {
      stream.getTracks().forEach((track) => { track.stop() })
      throw new RecordingError('cancelled')
    }

    this.stream = stream
    try {
      const context = new AudioContext()
      this.context = context
      if (context.state === 'suspended') {
        await context.resume()
      }
      if (this.isAborted()) {
        throw new RecordingError('cancelled')
      }

      const source = context.createMediaStreamSource(stream)
      const analyser = context.createAnalyser()
      analyser.fftSize = this.samples.length
      source.connect(analyser)
      this.source = source
      this.analyser = analyser

      const handleFrame = (frame: Float32Array): void => {
        if (this.lifetime.signal.aborted || this.stopped) return
        const segment = this.segmenter.push(frame, context.sampleRate)
        if (segment !== null) {
          callbacks.onSegment(segment)
        }
      }

      await this.attachPcmTap(context, source, handleFrame)

      for (const track of stream.getTracks()) {
        track.addEventListener('ended', () => {
          this.handleInterrupted(callbacks)
        }, { signal: this.lifetime.signal })
      }
    } catch (error) {
      await this.dispose()
      throw error
    }
  }

  /**
   * Read the live microphone RMS level for waveform rendering.
   * @returns RMS amplitude, or zero outside active capture.
   */
  amplitude(): number {
    if (!this.analyser) return 0
    this.analyser.getFloatTimeDomainData(this.samples)
    return frameRms(this.samples)
  }

  /**
   * Stop capture, flush any remaining buffered audio, and release tracks and AudioContext.
   * @param includeSilent - Whether to return buffered pre-roll even without VAD speech trigger.
   * @returns Remaining 16 kHz segment, or null when empty.
   */
  async stop(includeSilent: boolean): Promise<SpeechSegment | null> {
    this.stopped = true
    const tail = this.segmenter.flush(includeSilent)
    await this.dispose()
    return tail
  }

  /**
   * Release microphone tracks and AudioContext idempotently.
   * @returns Shared release promise.
   */
  dispose(): Promise<void> {
    if (!this.disposal) {
      const closing = Promise.withResolvers<void>()
      this.disposal = closing.promise
      void this.release().then(closing.resolve, closing.reject)
    }
    return this.disposal
  }

  private isAborted(): boolean {
    return this.lifetime.signal.aborted
  }

  private async attachPcmTap(
    context: AudioContext,
    source: MediaStreamAudioSourceNode,
    onFrame: (frame: Float32Array) => void,
  ): Promise<void> {
    const gain = context.createGain()
    gain.gain.value = 0
    gain.connect(context.destination)
    this.silentGain = gain

    const workletReady = await this.tryAttachWorklet(context, source, gain, onFrame)
    if (!workletReady) {
      throw new RecordingError('unavailable')
    }
  }

  private async tryAttachWorklet(
    context: AudioContext,
    source: MediaStreamAudioSourceNode,
    gain: GainNode,
    onFrame: (frame: Float32Array) => void,
  ): Promise<boolean> {
    const worklet: unknown = Reflect.get(context, 'audioWorklet')
    if (typeof AudioWorkletNode === 'undefined' || typeof worklet !== 'object' || worklet === null) {
      return false
    }
    const loaded = await this.loadWorkletModule(context)
    if (!loaded || this.isAborted()) return false
    const node = new AudioWorkletNode(context, WORKLET_PROCESSOR_NAME)
    node.port.onmessage = (event: MessageEvent<unknown>) => {
      if (event.data instanceof Float32Array) onFrame(event.data)
    }
    source.connect(node)
    node.connect(gain)
    this.processorNode = node
    return true
  }

  private async loadWorkletModule(context: AudioContext): Promise<boolean> {
    if (typeof Blob !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const blobUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }))
      let loadedFromBlob = false
      try {
        loadedFromBlob = await context.audioWorklet.addModule(blobUrl).then(() => true)
      } catch (_blobBlocked: unknown) {
        // Retry with an inline data URL when blob: URLs are blocked by environment policy.
      } finally {
        URL.revokeObjectURL(blobUrl)
      }
      if (loadedFromBlob) return true
    }
    try {
      await context.audioWorklet.addModule(`data:application/javascript;base64,${btoa(WORKLET_SOURCE)}`)
      return true
    } catch (_workletUnavailable: unknown) {
      // AudioWorklet loading failed under both blob and data URLs.
      return false
    }
  }

  private handleInterrupted(callbacks: VoiceCaptureCallbacks): void {
    if (this.lifetime.signal.aborted || this.stopped) return
    this.stopped = true
    const tail = this.segmenter.flush(false)
    void this.dispose().catch(() => undefined)
    try {
      callbacks.onInterrupted(new RecordingError('interrupted'), tail)
    } catch (error) {
      console.error('[harness-mesh] Speech recording interruption handler failed', error)
    }
  }

  private async release(): Promise<void> {
    this.stopped = true
    this.lifetime.abort(new RecordingError('cancelled'))
    try { this.processorNode?.disconnect() } catch (_disconnectFailed: unknown) {
      // Disconnecting an already detached audio node is harmless during teardown.
    }
    try { this.silentGain?.disconnect() } catch (_disconnectFailed: unknown) {
      // Disconnecting an already detached gain node is harmless during teardown.
    }
    try { this.source?.disconnect() } catch (_disconnectFailed: unknown) {
      // Disconnecting an already detached source node is harmless during teardown.
    }
    this.processorNode = undefined
    this.silentGain = undefined
    this.source = undefined
    this.stream?.getTracks().forEach((track) => { track.stop() })
    this.stream = undefined
    const context = this.context
    this.context = undefined
    this.analyser = undefined
    this.segmenter.reset()
    try {
      if (context && context.state !== 'closed') await context.close()
    } finally {
      this.onDispose()
    }
  }
}
