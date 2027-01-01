/**
 * Resilient, pause-segmented voice dictation control for DSH Mesh.
 *
 * Shadows the upstream `conversation.input.activity` microphone slot at higher
 * priority while `remote:speech` is mounted:
 * - Keeps recording across window blur / popups instead of discarding audio.
 * - Auto-flushes and transcribes remaining speech when the page hides or a
 *   microphone track ends unexpectedly.
 * - Streams pause-delimited segments through the existing speech remote in
 *   strict FIFO order, inserting text incrementally into the composer draft.
 *
 * @module @deepseek-ai/dsh-harness-mesh/client/ResilientVoiceInput
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TokenSpan } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import {
  Button,
  IconCloseOutlineRegular,
  IconMicrophoneOutlineRegular,
  IconStopFillRegular,
  Modal,
  StateDot,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  audioBase64,
  computeSegmentLimits,
  encodeWave,
  joinSegmentText,
  RecordingError,
  type SegmenterOptions,
  type SpeechSegment,
  type VoiceCapture,
} from './voice-audio.ts'
import {
  canRecord,
  extractTranscriptionFailureCode,
  localProvider,
  selectedProvider,
  voiceGuidance,
  type SpeechFailureCode,
  type SpeechProviderView,
  type SpeechReadiness,
  type SpeechSelection,
  type SpeechSelectionPatch,
  type SpeechTranscript,
  type SpeechTranscriptionRequest,
  type VoiceGuidance,
} from './voice-types.ts'
import type { MESH_LOCALE_NS, MeshLocaleKey } from './locales.ts'
import css from './ResilientVoiceInput.module.css'

/** Host callbacks injected into {@link ResilientVoiceInput} without exposing Cordis Context. */
export interface ResilientVoiceInputActions {
  /** Open the voice bundle settings details without starting preparation. */
  readonly openSettings: () => void
  /** Create one continuous microphone capture owned by the plugin lifecycle. */
  readonly createCapture: (options: SegmenterOptions) => VoiceCapture
  /** Send one 16 kHz WAV transcription request over `remote:speech`. */
  readonly transcribe: (
    request: SpeechTranscriptionRequest,
    signal: AbortSignal,
  ) => Promise<RemoteResult<SpeechTranscript>>
  /** Save updated speech provider or language preferences. */
  readonly configure: (patch: SpeechSelectionPatch) => Promise<void>
  /** Open DeepSeek account sign-in from the current click when available. */
  readonly signIn: () => void
}

/** Injected face combining actions and observable readiness/capability stores. */
export interface ResilientVoiceInputInjected extends ResilientVoiceInputActions {
  readonly hooks: {
    readonly speechReadiness: HostObservable<SpeechReadiness>
    readonly pluginNavigation: HostObservable<boolean>
    readonly accountSignIn: HostObservable<boolean>
  }
}

/** Composed props received by {@link ResilientVoiceInput} in `conversation.input.activity`. */
export type ResilientVoiceInputProps =
  Pick<PropsRuntime<'conversation.input.activity'>, 'sessionId' | 'inputActions' | 'locked' | 'onActiveChange'>
  & PropsLocale<typeof MESH_LOCALE_NS>
  & InjectFace<ResilientVoiceInputInjected>

type Phase = 'idle' | 'requesting' | 'recording' | 'transcribing' | 'feedback'

type FeedbackAction =
  | { readonly kind: 'sign-in' }
  | { readonly kind: 'use-local'; readonly provider: SpeechProviderView }

interface FatalFailure {
  readonly message: string
  readonly recovery?: FeedbackAction | undefined
}

interface QueuedSegment {
  readonly audioBase64: string
  readonly byteLength: number
}

interface ActiveSession {
  readonly capture: VoiceCapture
  readonly abort: AbortController
  readonly selection: SpeechSelection
  readonly cloud: boolean
  readonly maxAudioBytes: number
  span: TokenSpan
  phase: 'requesting' | 'recording' | 'transcribing'
  readonly queue: QueuedSegment[]
  draining: Promise<void> | null
  enqueuedSegments: number
  insertedSegments: number
  committedTail: string
  conflict: boolean
  uninserted: string
  fatalFailure: FatalFailure | undefined
}

const FAILURE_KEY_BY_CODE: Readonly<Record<SpeechFailureCode, MeshLocaleKey>> = {
  'sign-in-required': 'voice.failure.signInRequired',
  'api-key-invalid': 'voice.failure.apiKeyInvalid',
  'quota-exceeded': 'voice.failure.quotaExceeded',
  'rate-limited': 'voice.failure.rateLimited',
  'invalid-audio': 'voice.failure.invalidAudio',
  timeout: 'voice.failure.timeout',
  'service-unavailable': 'voice.failure.serviceUnavailable',
  'service-error': 'voice.failure.serviceError',
}

const RECORDING_ERROR_KEY: Readonly<Record<RecordingError['kind'], MeshLocaleKey>> = {
  unavailable: 'voice.error.unavailable',
  permission: 'voice.error.permission',
  empty: 'voice.error.empty',
  cancelled: 'voice.error.cancelled',
  interrupted: 'voice.error.interrupted',
  deviceMissing: 'voice.error.deviceMissing',
}

const SETUP_TITLE_KEY: Readonly<Record<VoiceGuidance, MeshLocaleKey>> = {
  install: 'voice.setup.installTitle',
  'install-or-sign-in': 'voice.setup.choiceTitle',
  'sign-in': 'voice.setup.signInTitle',
  unavailable: 'voice.setup.unavailableTitle',
}

const SETUP_BODY_KEY: Readonly<Record<VoiceGuidance, MeshLocaleKey>> = {
  install: 'voice.setup.installBody',
  'install-or-sign-in': 'voice.setup.choiceBody',
  'sign-in': 'voice.setup.signInBody',
  unavailable: 'voice.setup.unavailableBody',
}

async function disposeCapture(capture: VoiceCapture): Promise<void> {
  try {
    await capture.dispose()
  } catch (_closeFailed: unknown) {
    // Track release runs before AudioContext.close(); close failures must not mask results.
  }
}

function formatFailure(
  failure: unknown,
  t: PropsLocale<typeof MESH_LOCALE_NS>['t'],
): string {
  if (failure instanceof RecordingError) return t(RECORDING_ERROR_KEY[failure.kind])
  return t('voice.failed', { message: failure instanceof Error ? failure.message : String(failure) })
}

function resolveRecoveryAction(
  code: SpeechFailureCode,
  signInPresent: boolean,
  local: SpeechProviderView | undefined,
): FeedbackAction | undefined {
  if (code === 'sign-in-required' && signInPresent) return { kind: 'sign-in' }
  if ((code === 'service-unavailable' || code === 'quota-exceeded') && local !== undefined) {
    return { kind: 'use-local', provider: local }
  }
  return undefined
}

function formatActivityText(
  phase: Phase,
  message: string,
  provider: SpeechProviderView | undefined,
  cloud: boolean,
  t: PropsLocale<typeof MESH_LOCALE_NS>['t'],
): string {
  if (phase === 'feedback') return message
  if (phase === 'requesting') return t('voice.requesting')
  if (provider?.preparation.phase === 'waking') return t('voice.wakingShort')
  return t(cloud ? 'voice.transcribingCloud' : 'voice.transcribingShort')
}

function setupDetailsLabel(kind: VoiceGuidance, t: PropsLocale<typeof MESH_LOCALE_NS>['t']): string {
  if (kind === 'install') return t('voice.setup.open')
  if (kind === 'install-or-sign-in') return t('voice.setup.download')
  return t('voice.setup.details')
}

function formatLiveBadge(
  inFlightSegments: number,
  insertedSegments: number,
  t: PropsLocale<typeof MESH_LOCALE_NS>['t'],
): string | null {
  if (inFlightSegments > 0) return t('voice.liveTranscribing')
  if (insertedSegments > 0) return t('voice.liveSaved', { count: insertedSegments })
  return null
}

function Waveform({ capture, label }: { readonly capture: VoiceCapture | undefined; readonly label: string }) {
  const svg = useRef<SVGSVGElement>(null)
  useEffect(() => {
    const root = svg.current
    if (!root) return
    const bars = Array.from(root.querySelectorAll('line')).reverse()
      .map(element => ({ element, level: 0 }))
    let frame = 0
    let previous = -Infinity
    const draw = (now: number): void => {
      if (now - previous >= 50) {
        previous = now
        let next = capture?.amplitude() ?? 0
        for (const bar of bars) {
          const previousLevel = bar.level
          bar.level = next
          next = previousLevel
          const height = 1 + Math.min(1, bar.level * 5) * 17
          bar.element.setAttribute('y1', String(20 - height))
          bar.element.setAttribute('y2', String(20 + height))
        }
      }
      frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
    return () => { cancelAnimationFrame(frame) }
  }, [capture])

  return (
    <svg
      ref={svg}
      className={css.waveform}
      viewBox="0 0 640 40"
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
    >
      {Array.from({ length: 80 }, (_, index) => (
        <line
          key={index}
          x1={index * 8 + 4}
          x2={index * 8 + 4}
          y1="19"
          y2="21"
          stroke="currentColor"
          strokeWidth="3"
          strokeLinecap="round"
          opacity={0.25 + index / 120}
        />
      ))}
    </svg>
  )
}

interface VoiceSetupDialogProps {
  readonly open: boolean
  readonly kind: VoiceGuidance
  readonly onDismiss: () => void
  readonly onOpenDetails: (() => void) | undefined
  readonly onSignIn: (() => void) | undefined
  readonly onUseLocal: (() => void) | undefined
  readonly t: PropsLocale<typeof MESH_LOCALE_NS>['t']
}

function VoiceSetupDialog({
  open,
  kind,
  onDismiss,
  onOpenDetails,
  onSignIn,
  onUseLocal,
  t,
}: VoiceSetupDialogProps) {
  const offersSignIn = kind === 'sign-in' || kind === 'install-or-sign-in'
  const signIn = offersSignIn && onSignIn !== undefined
  const details = onOpenDetails !== undefined && kind !== 'sign-in'
  return (
    <Modal
      open={open}
      title={t(SETUP_TITLE_KEY[kind])}
      closeLabel={t('voice.cancel')}
      onClose={onDismiss}
      description={t(SETUP_BODY_KEY[kind])}
      footer={(
        <>
          {kind === 'sign-in' && onUseLocal !== undefined
            ? <Button variant="ghost" onClick={onUseLocal}>{t('voice.useLocal')}</Button>
            : <Button variant="ghost" onClick={onDismiss}>{t('voice.setup.later')}</Button>}
          {details && (
            <Button
              variant={signIn ? 'outline' : 'primary'}
              data-modal-autofocus={signIn ? undefined : true}
              onClick={onOpenDetails}
            >
              {setupDetailsLabel(kind, t)}
            </Button>
          )}
          {signIn && (
            <Button variant="primary" data-modal-autofocus onClick={onSignIn}>
              {t('voice.signIn')}
            </Button>
          )}
        </>
      )}
    />
  )
}

/**
 * Render the microphone trigger or expanded resilient dictation toolbar.
 * @param props - Session draft actions, speech readiness hooks, and translator.
 * @returns Rendered voice control or active capture row.
 */
export function ResilientVoiceInput({
  sessionId,
  inputActions,
  locked,
  onActiveChange,
  createCapture,
  transcribe,
  openSettings,
  configure,
  signIn,
  useSpeechReadiness,
  usePluginNavigation,
  useAccountSignIn,
  t,
}: ResilientVoiceInputProps) {
  const readiness = useSpeechReadiness(value => value)
  const catalog = readiness.catalog
  const navigable = usePluginNavigation(present => present)
  const signInPresent = useAccountSignIn(present => present)
  const provider = selectedProvider(catalog)
  const local = localProvider(catalog)

  const [switching, setSwitching] = useState<string>()
  useEffect(() => {
    if (switching !== undefined && catalog?.selection.providerId === switching) setSwitching(undefined)
  }, [switching, catalog])

  const usable = readiness.connected && canRecord(provider) && switching === undefined
  const cloud = provider?.location === 'cloud'

  const [phase, setPhase] = useState<Phase>('idle')
  const [message, setMessage] = useState('')
  const [pending, setPending] = useState('')
  const [action, setAction] = useState<FeedbackAction>()
  const [setupOpen, setSetupOpen] = useState(false)
  const [inFlightSegments, setInFlightSegments] = useState(0)
  const [insertedSegments, setInsertedSegments] = useState(0)

  useEffect(() => {
    if (usable) setSetupOpen(false)
  }, [usable])

  const current = useRef<ActiveSession>(undefined)
  const generation = useRef(0)
  const finishRef = useRef<(options: { readonly silentOnEmpty: boolean; readonly interrupted?: boolean }) => Promise<void>>(
    async () => {},
  )

  const expanded = phase !== 'idle'
  useLayoutEffect(() => {
    onActiveChange(expanded)
    return () => { onActiveChange(false) }
  }, [expanded, onActiveChange])

  const feedback = useCallback((text: string, recovery?: FeedbackAction): void => {
    setMessage(text)
    setAction(recovery)
    setPhase('feedback')
  }, [])

  const cancel = useCallback((): void => {
    generation.current += 1
    const active = current.current
    current.current = undefined
    if (active) {
      active.abort.abort()
      void disposeCapture(active.capture)
    }
    setInFlightSegments(0)
    setInsertedSegments(0)
    setPending('')
    setMessage('')
    setAction(undefined)
    setPhase('idle')
    setSetupOpen(false)
  }, [])

  const enqueueSegment = useCallback((active: ActiveSession, segment: SpeechSegment): void => {
    if (segment.samples.length === 0) return
    const wav = encodeWave(segment.samples)
    active.queue.push({
      audioBase64: audioBase64(wav),
      byteLength: wav.byteLength,
    })
    active.enqueuedSegments += 1
    setInFlightSegments(count => count + 1)
  }, [])

  const commitTranscript = useCallback((active: ActiveSession, rawText: string): void => {
    const piece = joinSegmentText(active.committedTail, rawText)
    if (piece === '') return
    if (!active.conflict) {
      const inserted = inputActions.insertText(piece, active.span)
      if (inserted) {
        active.insertedSegments += 1
        active.committedTail = (active.committedTail + piece).slice(-16)
        active.span = inputActions.captureInsertion()
        setInsertedSegments(active.insertedSegments)
        return
      }
      active.conflict = true
    }
    active.uninserted += piece
    active.committedTail = (active.committedTail + piece).slice(-16)
  }, [inputActions])

  const drainQueue = useCallback((active: ActiveSession, run: number): Promise<void> => {
    if (active.draining !== null) return active.draining
    const loop = (async (): Promise<void> => {
      while (active.queue.length > 0 && run === generation.current && !active.abort.signal.aborted) {
        const next = active.queue.shift()
        if (next === undefined) break
        try {
          if (next.byteLength > active.maxAudioBytes) {
            active.fatalFailure = { message: t('voice.tooLarge') }
            break
          }
          const result = await transcribe(
            {
              audioBase64: next.audioBase64,
              providerId: active.selection.providerId,
              language: active.selection.language,
            },
            active.abort.signal,
          )
          if (run !== generation.current) return
          if (!result.ok) {
            const code = extractTranscriptionFailureCode(result.error)
            if (code === undefined) {
              active.fatalFailure = { message: t('voice.failed', { message: result.error.message }) }
            } else {
              active.fatalFailure = {
                message: t(FAILURE_KEY_BY_CODE[code]),
                recovery: resolveRecoveryAction(code, signInPresent, local),
              }
            }
            break
          }
          commitTranscript(active, result.value.text)
        } catch (failure) {
          if (run !== generation.current) return
          active.fatalFailure = { message: formatFailure(failure, t) }
          break
        } finally {
          if (run === generation.current) {
            setInFlightSegments(count => Math.max(0, count - 1))
          }
        }
      }

      if (run !== generation.current) return
      if (active.fatalFailure !== undefined && active.phase === 'recording') {
        active.phase = 'transcribing'
        active.queue.length = 0
        await disposeCapture(active.capture)
        if (run !== generation.current) return
        current.current = undefined
        setInFlightSegments(0)
        if (active.uninserted !== '') setPending(active.uninserted)
        feedback(active.fatalFailure.message, active.fatalFailure.recovery)
      }
    })().finally(() => {
      active.draining = null
    })
    active.draining = loop
    return loop
  }, [commitTranscript, feedback, local, signInPresent, t, transcribe])

  const finish = useCallback(async ({
    silentOnEmpty,
    interrupted = false,
  }: {
    readonly silentOnEmpty: boolean
    readonly interrupted?: boolean
  }): Promise<void> => {
    const active = current.current
    if (!active || active.phase !== 'recording') return
    active.phase = 'transcribing'
    const run = generation.current
    setPhase('transcribing')
    try {
      const includeSilent = active.enqueuedSegments === 0
      const tail = await active.capture.stop(includeSilent)
      if (run !== generation.current) return
      const shouldSendTail = tail !== null && tail.samples.length > 0
        && (tail.hadSpeech || (includeSilent && (!silentOnEmpty || tail.durationSeconds >= 0.8)))
      if (shouldSendTail) {
        enqueueSegment(active, tail)
      }
      await drainQueue(active, run)
      if (run !== generation.current) return

      if (active.fatalFailure !== undefined) {
        if (active.uninserted !== '') setPending(active.uninserted)
        feedback(active.fatalFailure.message, active.fatalFailure.recovery)
        return
      }
      if (active.uninserted !== '') {
        setPending(active.uninserted)
        feedback(t('voice.conflict'))
        return
      }
      if (active.insertedSegments === 0) {
        if (interrupted) {
          feedback(t('voice.error.interrupted'))
          return
        }
        if (silentOnEmpty) {
          setPhase('idle')
          return
        }
        feedback(t('voice.error.empty'))
        return
      }
      if (interrupted) {
        feedback(t('voice.interruptedSaved'))
        return
      }
      setPhase('idle')
    } catch (failure) {
      await disposeCapture(active.capture)
      if (run === generation.current) {
        if (active.uninserted !== '') setPending(active.uninserted)
        feedback(formatFailure(failure, t))
      }
    } finally {
      if (run === generation.current) {
        current.current = undefined
        setInFlightSegments(0)
      }
    }
  }, [drainQueue, enqueueSegment, feedback, t])

  finishRef.current = finish

  useEffect(() => {
    setInFlightSegments(0)
    setInsertedSegments(0)
    setPending('')
    setMessage('')
    setAction(undefined)
    setPhase('idle')
    setSetupOpen(false)

    // Window blur (popups, external web pages, video windows) intentionally keeps recording active.
    // When the page actually becomes hidden, flush and transcribe spoken audio instead of discarding it.
    const handleVisibilityChange = (): void => {
      const active = current.current
      if (!document.hidden || !active) return
      if (active.phase === 'recording') {
        void finishRef.current({ silentOnEmpty: true })
      } else if (active.phase === 'requesting') {
        cancel()
      }
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && current.current) {
        event.preventDefault()
        cancel()
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      document.removeEventListener('keydown', handleKeyDown)
      generation.current += 1
      const active = current.current
      current.current = undefined
      if (active) {
        active.abort.abort()
        void disposeCapture(active.capture)
      }
    }
  }, [cancel, sessionId])

  const start = useCallback(async (): Promise<void> => {
    if (!catalog || !usable || locked || current.current) return
    const run = ++generation.current
    const limits = computeSegmentLimits(catalog.maxDurationSeconds, catalog.maxAudioBytes)
    const active: ActiveSession = {
      capture: createCapture(limits),
      abort: new AbortController(),
      selection: catalog.selection,
      cloud,
      maxAudioBytes: catalog.maxAudioBytes,
      span: inputActions.captureInsertion(),
      phase: 'requesting',
      queue: [],
      draining: null,
      enqueuedSegments: 0,
      insertedSegments: 0,
      committedTail: '',
      conflict: false,
      uninserted: '',
      fatalFailure: undefined,
    }
    current.current = active
    setInFlightSegments(0)
    setInsertedSegments(0)
    setMessage('')
    setPending('')
    setAction(undefined)
    setPhase('requesting')

    try {
      await active.capture.start({
        onSegment: (segment) => {
          if (run !== generation.current || current.current !== active || active.phase !== 'recording') return
          enqueueSegment(active, segment)
          void drainQueue(active, run)
        },
        onInterrupted: (_error, tailSegment) => {
          if (run !== generation.current || current.current !== active || active.phase === 'transcribing') return
          const hasBufferedAudio = (tailSegment !== null && tailSegment.hadSpeech)
            || active.queue.length > 0
            || active.draining !== null
            || active.insertedSegments > 0
          if (!hasBufferedAudio) {
            current.current = undefined
            active.abort.abort()
            setInFlightSegments(0)
            feedback(t('voice.error.interrupted'))
            return
          }
          active.phase = 'transcribing'
          setPhase('transcribing')
          if (tailSegment !== null && tailSegment.hadSpeech) {
            enqueueSegment(active, tailSegment)
          }
          void (async () => {
            await drainQueue(active, run)
            if (run !== generation.current) return
            current.current = undefined
            setInFlightSegments(0)
            if (active.fatalFailure !== undefined) {
              if (active.uninserted !== '') setPending(active.uninserted)
              feedback(active.fatalFailure.message, active.fatalFailure.recovery)
              return
            }
            if (active.uninserted !== '') {
              setPending(active.uninserted)
              feedback(t('voice.conflict'))
              return
            }
            feedback(active.insertedSegments > 0 ? t('voice.interruptedSaved') : t('voice.error.interrupted'))
          })()
        },
      })
      if (run !== generation.current || current.current !== active) return
      active.phase = 'recording'
      setPhase('recording')
    } catch (failure) {
      await disposeCapture(active.capture)
      if (run === generation.current) {
        current.current = undefined
        feedback(formatFailure(failure, t))
      }
    }
  }, [catalog, cloud, createCapture, drainQueue, enqueueSegment, feedback, inputActions, locked, t, usable])

  const guidance = voiceGuidance(catalog, readiness.connected)

  const applyLocalProvider = useCallback((target: SpeechProviderView): void => {
    setSetupOpen(false)
    setAction(undefined)
    setPhase('idle')
    setSwitching(target.id)
    void configure({ providerId: target.id }).then(
      () => {
        if (target.preparation.phase === 'unprepared' && navigable) openSettings()
      },
      (failure: unknown) => {
        setSwitching(undefined)
        feedback(formatFailure(failure, t))
      },
    )
  }, [configure, feedback, navigable, openSettings, t])

  const requestSignIn = useCallback((): void => {
    setSetupOpen(false)
    setAction(undefined)
    setPhase('idle')
    signIn()
  }, [signIn])

  const preventTriggerMouseDown = useCallback((event: MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault()
  }, [])

  const startOrSetup = useCallback((): void => {
    if (usable) void start()
    else setSetupOpen(true)
  }, [start, usable])

  const dismissSetup = useCallback((): void => { setSetupOpen(false) }, [])
  const openSetupDetails = useCallback((): void => { setSetupOpen(false); openSettings() }, [openSettings])
  const stopRecording = useCallback((): void => { void finish({ silentOnEmpty: false }) }, [finish])

  const insertPending = useCallback((): void => {
    if (inputActions.insertText(pending, inputActions.captureInsertion())) {
      setPending('')
      setPhase('idle')
    }
  }, [inputActions, pending])

  const retryRecording = useCallback((): void => { void start() }, [start])

  const applyLocal = useCallback((): void => {
    if (local === undefined) return
    applyLocalProvider(local)
  }, [applyLocalProvider, local])

  const applyActionProvider = useCallback((): void => {
    if (action === undefined || action.kind === 'sign-in') return
    applyLocalProvider(action.provider)
  }, [action, applyLocalProvider])

  if (!expanded) {
    return (
      <>
        <Tooltip label={t(cloud ? 'voice.dictateCloud' : 'voice.dictate')} disabled={!usable} side="top" portal>
          <span className={css.triggerAnchor}>
            <Button
              className={css.trigger}
              size="sm"
              disabled={locked}
              aria-label={t(usable ? 'voice.start' : 'voice.setup.trigger')}
              aria-haspopup={usable ? undefined : 'dialog'}
              onMouseDown={preventTriggerMouseDown}
              onClick={startOrSetup}
            >
              <IconMicrophoneOutlineRegular size={18} />
            </Button>
          </span>
        </Tooltip>
        <VoiceSetupDialog
          open={setupOpen && guidance !== null}
          kind={guidance ?? 'unavailable'}
          onDismiss={dismissSetup}
          onOpenDetails={navigable ? openSetupDetails : undefined}
          onSignIn={signInPresent ? requestSignIn : undefined}
          onUseLocal={local === undefined ? undefined : applyLocal}
          t={t}
        />
      </>
    )
  }

  const liveBadgeText = formatLiveBadge(inFlightSegments, insertedSegments, t)

  return (
    <div className={css.captureRow} data-voice-activity={phase}>
      <Button
        type="button"
        className={css.roundButton}
        size="sm"
        aria-label={t(pending !== '' ? 'voice.discard' : 'voice.cancel')}
        onClick={cancel}
      >
        <IconCloseOutlineRegular size={14} />
      </Button>
      {phase === 'recording' ? (
        <>
          <Waveform capture={current.current?.capture} label={t('voice.recording')} />
          {liveBadgeText !== null && (
            <span className={css.liveBadge} role="status" title={liveBadgeText}>
              {inFlightSegments > 0 && <StateDot state="ongoing" />}
              {liveBadgeText}
            </span>
          )}
        </>
      ) : (
        <span className={css.activityMessage} role="status" title={pending || message}>
          {(phase === 'requesting' || phase === 'transcribing') && <StateDot state="ongoing" />}
          {formatActivityText(phase, message, provider, current.current?.cloud === true, t)}
        </span>
      )}
      {phase === 'recording' && (
        <Button
          type="button"
          className={css.roundButton}
          size="sm"
          aria-label={t('voice.stop')}
          onClick={stopRecording}
        >
          <IconStopFillRegular size={14} />
        </Button>
      )}
      {phase === 'feedback' && action !== undefined && (
        <Button
          className={css.inlineAction}
          size="sm"
          type="button"
          onClick={action.kind === 'sign-in' ? requestSignIn : applyActionProvider}
        >
          {t(action.kind === 'sign-in' ? 'voice.signIn' : 'voice.useLocal')}
        </Button>
      )}
      {phase === 'feedback' && (
        pending !== '' ? (
          <Button className={css.inlineAction} size="sm" type="button" onClick={insertPending}>
            {t('voice.insert')}
          </Button>
        ) : (
          <Button
            className={css.roundButton}
            size="sm"
            type="button"
            aria-label={t('voice.retryRecording')}
            disabled={!usable || locked}
            onClick={retryRecording}
          >
            <IconMicrophoneOutlineRegular size={18} />
          </Button>
        )
      )}
    </div>
  )
}
