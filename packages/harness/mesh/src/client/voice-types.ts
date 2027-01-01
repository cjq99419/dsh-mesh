/**
 * Structural client types and readiness helpers for the optional `remote:speech`
 * namespace, kept independent of experimental package imports.
 *
 * @module @deepseek-ai/dsh-harness-mesh/client/voice-types
 */

import type { RemoteResult, RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'

/** Readiness phase reported by a Host speech recognition provider. */
export type SpeechPreparationPhase =
  | 'unprepared'
  | 'preparing'
  | 'ready'
  | 'standby'
  | 'waking'
  | 'unavailable'
  | 'failed'

/** Provider preparation state snapshot sent over `remote:speech`. */
export interface SpeechPreparationState {
  readonly phase: SpeechPreparationPhase
  readonly message?: string
  readonly reason?: string
}

/** Provider descriptor advertised in the Host speech catalog. */
export interface SpeechProviderView {
  readonly id: string
  readonly name: string
  readonly location: 'host-local' | 'cloud'
  readonly languages: readonly string[]
  readonly preparation: SpeechPreparationState
}

/** Effective Host speech provider and language selection. */
export interface SpeechSelection {
  readonly mode: 'auto' | 'explicit'
  readonly providerId: string
  readonly language: string
}

/** Host speech catalog snapshot returned by `remote.speech.follow`. */
export interface SpeechCatalog {
  readonly providers: readonly SpeechProviderView[]
  readonly selection: SpeechSelection
  readonly maxAudioBytes: number
  readonly maxDurationSeconds: number
}

/** Patch sent to `remote.speech.configure`. */
export interface SpeechSelectionPatch {
  readonly providerId?: string
  readonly language?: string
}

/** Audio transcription payload sent to `remote.speech.transcribe`. */
export interface SpeechTranscriptionRequest {
  readonly audioBase64: string
  readonly providerId?: string
  readonly language?: string
}

/** Transcription result returned by `remote.speech.transcribe`. */
export interface SpeechTranscript {
  readonly text: string
  readonly audioSeconds: number
  readonly inferenceSeconds: number
}

/** Classified transcription failure code carried in `RemoteError.details.code`. */
export type SpeechFailureCode =
  | 'sign-in-required'
  | 'api-key-invalid'
  | 'quota-exceeded'
  | 'rate-limited'
  | 'invalid-audio'
  | 'timeout'
  | 'service-unavailable'
  | 'service-error'

/** Live Client readiness mirror of the `remote:speech` stream. */
export interface SpeechReadiness {
  readonly catalog: SpeechCatalog | null
  readonly connected: boolean
  readonly error: string | null
}

/** Guidance modal kind shown when clicking the microphone before recognition is ready. */
export type VoiceGuidance = 'install' | 'install-or-sign-in' | 'sign-in' | 'unavailable'

/** Runtime surface of the optional `remote.speech` namespace. */
export interface SpeechRemoteNamespace {
  readonly follow: (signal?: AbortSignal) => RemoteStreamHandle<SpeechCatalog, never>
  readonly transcribe: (
    request: SpeechTranscriptionRequest,
    signal?: AbortSignal,
  ) => Promise<RemoteResult<SpeechTranscript>>
  readonly configure: (patch: SpeechSelectionPatch) => Promise<RemoteResult<void>>
}

const KNOWN_FAILURE_CODES: ReadonlySet<string> = new Set<SpeechFailureCode>([
  'sign-in-required',
  'api-key-invalid',
  'quota-exceeded',
  'rate-limited',
  'invalid-audio',
  'timeout',
  'service-unavailable',
  'service-error',
])

/**
 * Validate and extract a typed `remote.speech` namespace from an untyped remote table.
 * @param remote - Client remote service object.
 * @returns The speech remote namespace when mounted, or undefined otherwise.
 */
export function resolveSpeechRemote(remote: object): SpeechRemoteNamespace | undefined {
  const candidate: unknown = Reflect.get(remote, 'speech')
  if (typeof candidate !== 'object' || candidate === null) return undefined
  const follow: unknown = Reflect.get(candidate, 'follow')
  const transcribe: unknown = Reflect.get(candidate, 'transcribe')
  const configure: unknown = Reflect.get(candidate, 'configure')
  if (typeof follow !== 'function' || typeof transcribe !== 'function' || typeof configure !== 'function') {
    return undefined
  }
  return {
    follow: signal => follow.call(candidate, signal) as RemoteStreamHandle<SpeechCatalog, never>,
    transcribe: (request, signal) => transcribe.call(candidate, request, signal) as Promise<RemoteResult<SpeechTranscript>>,
    configure: patch => configure.call(candidate, patch) as Promise<RemoteResult<void>>,
  }
}

/**
 * Extract a known speech failure code from `RemoteError.details`.
 * @param details - Error details record from a failed RemoteResult.
 * @returns Validated failure code, or undefined when unclassified.
 */
export function extractSpeechFailureCode(details: unknown): SpeechFailureCode | undefined {
  if (typeof details !== 'object' || details === null) return undefined
  const code: unknown = Reflect.get(details, 'code')
  if (typeof code === 'string' && KNOWN_FAILURE_CODES.has(code)) {
    return code as SpeechFailureCode
  }
  return undefined
}

/**
 * Extract a classified speech transcription failure code from a failed RemoteError object.
 * @param error - RemoteError object returned by `remote.speech.transcribe`.
 * @returns Validated failure code when `error.code === 'speech/transcription-failed'`, else undefined.
 */
export function extractTranscriptionFailureCode(error: object): SpeechFailureCode | undefined {
  const remoteCode: unknown = Reflect.get(error, 'code')
  if (remoteCode !== 'speech/transcription-failed') return undefined
  return extractSpeechFailureCode(Reflect.get(error, 'details'))
}

/**
 * Find the provider that the saved selection resolves to.
 * @param catalog - Latest Host speech catalog.
 * @returns Selected provider view, or undefined when absent.
 */
export function selectedProvider(catalog: SpeechCatalog | null): SpeechProviderView | undefined {
  return catalog?.providers.find(provider => provider.id === catalog.selection.providerId)
}

/**
 * Find the first Host-local provider available for cloud fallback.
 * @param catalog - Latest Host speech catalog.
 * @returns Local provider view, or undefined when absent.
 */
export function localProvider(catalog: SpeechCatalog | null): SpeechProviderView | undefined {
  return catalog?.providers.find(provider => provider.location === 'host-local')
}

/**
 * Decide whether a provider can start recording without preparation.
 * @param provider - Target provider view.
 * @returns True when recording can begin immediately.
 */
export function canRecord(provider: SpeechProviderView | undefined): boolean {
  const phase = provider?.preparation.phase
  return phase === 'ready' || phase === 'standby' || phase === 'waking'
}

/**
 * Compute setup guidance when clicking the microphone while recognition is not ready.
 * @param catalog - Latest Host speech catalog.
 * @param connected - Whether the readiness stream is connected.
 * @returns Guidance modal kind, or null when recording can start immediately.
 */
export function voiceGuidance(catalog: SpeechCatalog | null, connected: boolean): VoiceGuidance | null {
  const provider = selectedProvider(catalog)
  if (!connected || catalog === null || provider === undefined) return 'unavailable'
  if (canRecord(provider)) return null
  if (provider.location === 'cloud' && provider.preparation.phase === 'unavailable') return 'sign-in'
  if (provider.location !== 'host-local' || provider.preparation.phase !== 'unprepared') return 'unavailable'
  const signInWouldHelp = catalog.selection.mode === 'auto'
    && catalog.providers.some(row => row.location === 'cloud' && row.preparation.phase === 'unavailable')
  return signInWouldHelp ? 'install-or-sign-in' : 'install'
}
