/**
 * Settings section (`settings.section`, id: `'harness-quotas'`) rendering
 * read-only subscription quota usage for Claude Code, Codex, and Antigravity.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessQuotaSettingsSection
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { IconRefreshOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { HarnessQuotaCards } from './HarnessQuotaCards.tsx'
import type { HarnessClientState } from './store.ts'
import sectionCss from './HarnessSettingsSection.module.css'
import quotaCss from './HarnessQuota.module.css'

/** Registration-side business face for the Settings -> Agent quotas section. */
export interface HarnessQuotaSettingsSectionInjected {
  hooks: {
    harnessState: SnapshotStore<HarnessClientState>
  }
  refreshQuotas: () => Promise<void>
}

export type HarnessQuotaSettingsSectionProps =
  PropsRuntime<'settings.section'>
  & PropsLocale<'harnessRuntime'>
  & InjectFace<HarnessQuotaSettingsSectionInjected>

/**
 * Render the Settings -> Agent quotas read-only panel.
 *
 * @param props - Slot runtime, locale translator, cached store hook, and refresh callback.
 * @returns Settings section element.
 */
export function HarnessQuotaSettingsSection({
  useHarnessState,
  refreshQuotas,
  t,
}: HarnessQuotaSettingsSectionProps) {
  const quotas = useHarnessState(snapshot => snapshot.quotas)
  const loaded = quotas.checkedAt !== undefined
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const handleRefresh = useCallback(async () => {
    if (refreshing) return
    setRefreshing(true)
    setError(null)
    try {
      await refreshQuotas()
    } catch (err: unknown) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (mountedRef.current) setRefreshing(false)
    }
  }, [refreshQuotas, refreshing])

  const updatedTime = quotas.checkedAt !== undefined
    ? new Date(quotas.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : undefined

  return (
    <section className={sectionCss.section} data-harness-quota-settings="">
      <div className={sectionCss.header}>
        <div className={sectionCss.headingGroup}>
          <div className={sectionCss.titleRow}>
            <h2 className={sectionCss.title}>{t('quota.title')}</h2>
            {updatedTime !== undefined ? (
              <span className={quotaCss.updatedMeta}>
                {t('quota.updatedAt').replace('{time}', updatedTime)}
              </span>
            ) : null}
          </div>
          <p className={sectionCss.intro}>{t('quota.intro')}</p>
        </div>
        <button
          type="button"
          className={sectionCss.refreshBtn}
          disabled={refreshing}
          data-harness-quota-refresh=""
          onClick={() => { void handleRefresh() }}
        >
          <IconRefreshOutlineRegular size={14} />
          <span>{refreshing ? t('quota.refreshing') : t('quota.refresh')}</span>
        </button>
      </div>

      {error !== null ? <div className={sectionCss.errorBox}>{error}</div> : null}

      {!loaded ? (
        <div className={sectionCss.loading}>{t('quota.loading')}</div>
      ) : (
        <HarnessQuotaCards items={quotas.quotas} variant="full" t={t} />
      )}
    </section>
  )
}
