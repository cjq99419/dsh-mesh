/**
 * Settings section (`settings.section`, id: `'harnesses'`) providing a graphical
 * table and inline forms for configuring local Claude Code, Codex, Antigravity,
 * and DSH Standard environments.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessSettingsSection
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { IconRefreshOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { HarnessConfigUpdate, HarnessEnvironmentStatus } from '../types.ts'
import { HarnessConfigTable } from './HarnessConfigTable.tsx'
import type { HarnessClientState } from './store.ts'
import css from './HarnessSettingsSection.module.css'

/** Registration-side business face for the Settings -> Harnesses section. */
export interface HarnessSettingsSectionInjected {
  hooks: {
    harnessState: SnapshotStore<HarnessClientState>
  }
  recheckEnvironments: () => Promise<void>
  saveConfig: (update: HarnessConfigUpdate) => Promise<HarnessEnvironmentStatus>
  resetConfig: (harness: string) => Promise<HarnessEnvironmentStatus>
}

export type HarnessSettingsSectionProps =
  PropsRuntime<'settings.section'>
  & PropsLocale<'harnessRuntime'>
  & InjectFace<HarnessSettingsSectionInjected>

/**
 * Render the graphical agent harness configuration table from the latest cached
 * background environment snapshot.
 *
 * @param props - Slot runtime, locale translator, cached state hook, and config/recheck callbacks.
 * @returns Settings section element.
 */
export function HarnessSettingsSection({
  useHarnessState,
  recheckEnvironments,
  saveConfig,
  resetConfig,
  t,
}: HarnessSettingsSectionProps) {
  const environments = useHarnessState(snapshot => snapshot.environments)
  const items = environments.statuses
  const loaded = environments.checkedAt !== undefined
  const [rechecking, setRechecking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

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

  const readyCount = items.filter(item => item.status === 'ready').length

  return (
    <section className={css.section} data-harness-settings-section="">
      <div className={css.header}>
        <div className={css.headingGroup}>
          <div className={css.titleRow}>
            <h2 className={css.title}>{t('settings.title')}</h2>
            {items.length > 0 ? (
              <span className={css.summaryBadge}>
                {t('settings.readySummary')
                  .replace('{ready}', String(readyCount))
                  .replace('{total}', String(items.length))}
              </span>
            ) : null}
          </div>
          <p className={css.intro}>{t('settings.intro')}</p>
        </div>
        <button
          type="button"
          className={css.refreshBtn}
          disabled={rechecking}
          data-harness-env-recheck=""
          onClick={() => { void handleRecheck() }}
        >
          <IconRefreshOutlineRegular size={14} />
          <span>{rechecking ? t('settings.checking') : t('settings.recheck')}</span>
        </button>
      </div>

      {error !== null ? <div className={css.errorBox}>{error}</div> : null}

      {!loaded ? (
        <div className={css.loading}>{t('settings.checking')}</div>
      ) : (
        <HarnessConfigTable
          items={items}
          saveConfig={saveConfig}
          resetConfig={resetConfig}
          t={t}
        />
      )}
    </section>
  )
}
