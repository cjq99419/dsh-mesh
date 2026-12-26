/**
 * First-run multi-agent setup wizard registered on `settings.onboarding`.
 *
 * Replaces the upstream DeepSeek-only initialization with a guided configuration
 * table for Claude Code, Codex, Antigravity, and DSH Standard.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessOnboardingModal
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  Button,
  FishLogo,
  IconRefreshOutlineRegular,
  Modal,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { HarnessConfigUpdate, HarnessEnvironmentStatus, HarnessOnboardingState } from '../types.ts'
import { HarnessConfigTable } from './HarnessConfigTable.tsx'
import type { HarnessClientState } from './store.ts'
import css from './HarnessOnboardingModal.module.css'

const ignoreImplicitDismiss = (): void => {}

/** Registration-side business face for the multi-agent onboarding step. */
export interface HarnessOnboardingInjected {
  hooks: {
    harnessState: SnapshotStore<HarnessClientState>
  }
  getOnboardingState: () => Promise<HarnessOnboardingState>
  completeOnboarding: () => Promise<HarnessOnboardingState>
  recheckEnvironments: () => Promise<void>
  saveConfig: (update: HarnessConfigUpdate) => Promise<HarnessEnvironmentStatus>
  resetConfig: (harness: string) => Promise<HarnessEnvironmentStatus>
}

export type HarnessOnboardingModalProps =
  PropsRuntime<'settings.onboarding'>
  & PropsLocale<'harnessRuntime'>
  & InjectFace<HarnessOnboardingInjected>

/**
 * Render the multi-agent setup wizard on first launch until the user finishes or skips.
 *
 * @param props - Settings onboarding runtime props, locale translator, cached state hook, and host callbacks.
 * @returns Onboarding modal or null while deciding / already completed.
 */
export function HarnessOnboardingModal({
  explicit,
  complete,
  openSection,
  useHarnessState,
  getOnboardingState,
  completeOnboarding,
  recheckEnvironments,
  saveConfig,
  resetConfig,
  t,
}: HarnessOnboardingModalProps) {
  const environments = useHarnessState(snapshot => snapshot.environments)
  const items = environments.statuses
  const loaded = environments.checkedAt !== undefined
  const [phase, setPhase] = useState<'deciding' | 'visible' | 'done'>('deciding')
  const [rechecking, setRechecking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const mountedRef = useRef(true)
  const finishedRef = useRef(false)

  const finishStep = useCallback((): void => {
    if (finishedRef.current) return
    finishedRef.current = true
    setPhase('done')
    complete()
  }, [complete])

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    let cancelled = false
    if (explicit === true) {
      setPhase('visible')
      return
    }
    void getOnboardingState().then((state) => {
      if (cancelled || !mountedRef.current) return
      if (state.completed) {
        finishStep()
      } else {
        setPhase('visible')
      }
    }).catch(() => {
      if (!cancelled && mountedRef.current) {
        // Avoid blocking workspace entry if the onboarding check RPC is unavailable.
        finishStep()
      }
    })
    return () => { cancelled = true }
  }, [explicit, finishStep, getOnboardingState])

  const handleRecheck = useCallback(async () => {
    if (rechecking) return
    setRechecking(true)
    setError(null)
    try {
      await recheckEnvironments()
    } catch (err: unknown) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (mountedRef.current) setRechecking(false)
    }
  }, [recheckEnvironments, rechecking])

  useEffect(() => {
    if (phase !== 'visible') return
    const appRoot = document.getElementById('root')
    if (appRoot === null) return
    const previous = appRoot.inert
    appRoot.inert = true
    return () => { appRoot.inert = previous }
  }, [phase])

  const handleFinish = useCallback(async (openModels = false): Promise<void> => {
    if (submitting) return
    setSubmitting(true)
    try {
      await completeOnboarding()
    } catch (_persistFailed: unknown) {
      // Proceed into the workspace even if persisting the flag fails transiently.
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
    finishStep()
    if (openModels) openSection('models')
  }, [submitting, completeOnboarding, finishStep, openSection])

  const handleOpenModels = useCallback((): void => { void handleFinish(true) }, [handleFinish])
  const handleComplete = useCallback((): void => { void handleFinish(false) }, [handleFinish])

  if (phase !== 'visible') return null

  const readyCount = items.filter(item => item.status === 'ready').length
  const defaultExpandedId = items.length > 0 && readyCount === 0
    ? (items.find(item => item.status !== 'ready')?.id ?? items[0]?.id ?? null)
    : null

  return (
    <Modal
      open
      title={t('onboarding.title')}
      onClose={ignoreImplicitDismiss}
      headless
      className={css.dialog as string}
    >
      <div className={css.content} data-harness-onboarding-modal="">
        <header className={css.header}>
          <div className={css.headerMain}>
            <span className={css.logoBox} aria-hidden="true">
              <FishLogo size={24} />
            </span>
            <div className={css.titleGroup}>
              <h2 className={css.title}>{t('onboarding.title')}</h2>
              <p className={css.subtitle}>{t('onboarding.subtitle')}</p>
            </div>
          </div>
          <div className={css.headerActions}>
            {items.length > 0 ? (
              <span className={css.summaryBadge}>
                {t('settings.readySummary')
                  .replace('{ready}', String(readyCount))
                  .replace('{total}', String(items.length))}
              </span>
            ) : null}
            <button
              type="button"
              className={css.recheckBtn}
              disabled={rechecking}
              onClick={() => { void handleRecheck() }}
            >
              <IconRefreshOutlineRegular size={13} />
              <span>{rechecking ? t('settings.checking') : t('settings.recheck')}</span>
            </button>
          </div>
        </header>

        <div className={css.body}>
          {error !== null ? <div className={css.errorBox}>{error}</div> : null}
          {!loaded ? (
            <div className={css.loading}>{t('settings.checking')}</div>
          ) : (
            <HarnessConfigTable
              items={items}
              defaultExpandedId={defaultExpandedId}
              saveConfig={saveConfig}
              resetConfig={resetConfig}
              onOpenModelsSettings={handleOpenModels}
              t={t}
            />
          )}
        </div>

        <footer className={css.footer}>
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            data-harness-onboarding-skip=""
            onClick={handleComplete}
          >
            {t('onboarding.skip')}
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={submitting}
            data-harness-onboarding-done=""
            onClick={handleComplete}
          >
            {submitting ? t('onboarding.completing') : t('onboarding.done')}
          </Button>
        </footer>
      </div>
    </Modal>
  )
}
