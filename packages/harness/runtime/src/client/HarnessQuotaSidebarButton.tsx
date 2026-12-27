/**
 * Sidebar footer action (`sidebar.footer.action`, id: `'harness-quotas'`)
 * providing quick read-only access to Claude Code, Codex, and Antigravity
 * subscription quotas via a floating popover above the sidebar footer.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessQuotaSidebarButton
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  IconCloseOutlineRegular,
  IconGaugeOutlineRegular,
  IconRefreshOutlineRegular,
  Tooltip,
  useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { HarnessQuotaStatus } from '../types.ts'
import { HarnessQuotaCards } from './HarnessQuotaCards.tsx'
import type { HarnessClientState } from './store.ts'
import css from './HarnessQuota.module.css'

/** Registration-side business face for the sidebar footer quota widget. */
export interface HarnessQuotaSidebarInjected {
  hooks: {
    harnessState: SnapshotStore<HarnessClientState>
  }
  refreshQuotas: () => Promise<void>
}

export type HarnessQuotaSidebarButtonProps =
  PropsRuntime<'sidebar.footer.action'>
  & PropsLocale<'harnessRuntime'>
  & InjectFace<HarnessQuotaSidebarInjected>

function lowestRemainingPercent(items: readonly HarnessQuotaStatus[]): number | undefined {
  let lowest: number | undefined
  for (const item of items) {
    if (item.status !== 'ok' && item.status !== 'rate-limited') continue
    for (const win of item.windows) {
      if (lowest === undefined || win.remainingPercent < lowest) {
        lowest = win.remainingPercent
      }
    }
  }
  return lowest
}

/**
 * Render the sidebar footer quota button and its dismissible floating popover.
 *
 * @param props - Sidebar column state (`wide`), locale translator, store hook, and refresh callback.
 * @returns Sidebar footer action element.
 */
export function HarnessQuotaSidebarButton({
  wide,
  useHarnessState,
  refreshQuotas,
  t,
}: HarnessQuotaSidebarButtonProps) {
  const quotas = useHarnessState(snapshot => snapshot.quotas)
  const [open, setOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [panelPos, setPanelPos] = useState<{ readonly left: number; readonly bottom: number }>({
    left: 12,
    bottom: 64,
  })
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useDismissOnOutsidePointer(rootRef, open, setOpen)

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const rect = triggerRef.current?.getBoundingClientRect()
    if (rect === undefined) return
    const viewportWidth = window.innerWidth
    const viewportHeight = window.innerHeight
    const left = Math.max(12, Math.min(rect.left, viewportWidth - 372))
    const bottom = Math.max(12, viewportHeight - rect.top + 8)
    setPanelPos({ left, bottom })
  }, [open, wide])

  const handleRefresh = useCallback(async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      await refreshQuotas()
    } finally {
      if (mountedRef.current) setRefreshing(false)
    }
  }, [refreshQuotas, refreshing])

  const lowest = lowestRemainingPercent(quotas.quotas)
  const summaryText = lowest !== undefined ? `${Math.round(lowest)}%` : undefined
  const updatedTime = quotas.checkedAt !== undefined
    ? new Date(quotas.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : undefined

  const triggerButton = (
    <button
      ref={triggerRef}
      type="button"
      className={css.trigger}
      aria-label={t('quota.sidebarTooltip')}
      aria-expanded={open}
      data-harness-quota-trigger=""
      data-active={open ? '' : undefined}
      onClick={() => { setOpen(prev => !prev) }}
    >
      <IconGaugeOutlineRegular size={18} />
      {wide ? (
        <>
          <span className={css.triggerLabel}>{t('quota.sidebarLabel')}</span>
          {summaryText !== undefined ? (
            <span className={css.triggerSummary}>{summaryText}</span>
          ) : null}
        </>
      ) : null}
    </button>
  )

  return (
    <div ref={rootRef} className={wide ? css.layer : `${css.layer} ${css.rail}`}>
      {wide ? (
        triggerButton
      ) : (
        <Tooltip label={t('quota.sidebarTooltip')} side="right" delayMs={300}>
          {triggerButton}
        </Tooltip>
      )}

      {open ? (
        <div
          className={css.panel}
          role="dialog"
          aria-label={t('quota.title')}
          data-harness-quota-popover=""
          style={{ left: panelPos.left, bottom: panelPos.bottom }}
        >
          <div className={css.panelHeader}>
            <div className={css.panelTitleGroup}>
              <h3 className={css.panelTitle}>{t('quota.title')}</h3>
              {updatedTime !== undefined ? (
                <span className={css.updatedMeta}>
                  {t('quota.updatedAt').replace('{time}', updatedTime)}
                </span>
              ) : null}
            </div>
            <div className={css.panelActions}>
              <Tooltip label={t('quota.refresh')} side="bottom" delayMs={400}>
                <button
                  type="button"
                  className={css.iconBtn}
                  aria-label={t('quota.refresh')}
                  disabled={refreshing}
                  data-harness-quota-popover-refresh=""
                  onClick={() => { void handleRefresh() }}
                >
                  <IconRefreshOutlineRegular size={14} />
                </button>
              </Tooltip>
              <Tooltip label={t('quota.close')} side="bottom" delayMs={400}>
                <button
                  type="button"
                  className={css.iconBtn}
                  aria-label={t('quota.close')}
                  onClick={() => { setOpen(false) }}
                >
                  <IconCloseOutlineRegular size={14} />
                </button>
              </Tooltip>
            </div>
          </div>
          <div className={css.panelBody}>
            {quotas.checkedAt === undefined ? (
              <div className={css.empty}>{t('quota.loading')}</div>
            ) : (
              <HarnessQuotaCards items={quotas.quotas} variant="compact" t={t} />
            )}
          </div>
        </div>
      ) : null}
    </div>
  )
}
