/**
 * Shared read-only quota cards for Claude Code, Codex, and Antigravity.
 *
 * Rendered in both the Settings -> Agent quotas section and the sidebar
 * footer quota popover.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessQuotaCards
 */

import type { HarnessQuotaCredits, HarnessQuotaStatus, HarnessQuotaWindow } from '../types.ts'
import { HarnessIcon } from './HarnessIcon.tsx'
import type { HarnessLocaleKey } from './locales.ts'
import css from './HarnessQuota.module.css'

export interface HarnessQuotaCardsProps {
  readonly items: readonly HarnessQuotaStatus[]
  readonly variant: 'full' | 'compact'
  readonly t: (key: HarnessLocaleKey) => string
  readonly now?: number
}

/**
 * Format an ISO 8601 reset timestamp into a localized countdown string.
 *
 * @param resetAt - ISO 8601 UTC timestamp string.
 * @param t - Localized translator.
 * @param now - Reference epoch time in milliseconds.
 * @returns Localized countdown label, or `undefined` when invalid.
 */
export function formatQuotaReset(
  resetAt: string | undefined,
  t: (key: HarnessLocaleKey) => string,
  now: number = Date.now(),
): string | undefined {
  if (resetAt === undefined) return undefined
  const targetMs = Date.parse(resetAt)
  if (!Number.isFinite(targetMs)) return undefined
  const diffMs = targetMs - now
  if (diffMs <= 60_000) return t('quota.resettingSoon')
  const totalMinutes = Math.floor(diffMs / 60_000)
  const days = Math.floor(totalMinutes / (24 * 60))
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60)
  const minutes = totalMinutes % 60
  const duration = days > 0
    ? t('quota.duration.days').replace('{d}', String(days)).replace('{h}', String(hours))
    : hours > 0
      ? t('quota.duration.hours').replace('{h}', String(hours)).replace('{m}', String(minutes))
      : t('quota.duration.minutes').replace('{m}', String(Math.max(1, minutes)))
  return t('quota.resetsIn').replace('{duration}', duration)
}

function formatPercent(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

function barToneClass(remainingPercent: number): string {
  if (remainingPercent <= 10) return css.barCritical ?? ''
  if (remainingPercent <= 30) return css.barWarning ?? ''
  return css.barHealthy ?? ''
}

function statusMeta(
  status: HarnessQuotaStatus['status'],
  t: (key: HarnessLocaleKey) => string,
): { readonly label: string; readonly className: string } {
  switch (status) {
    case 'ok':
      return { label: t('quota.status.ok'), className: css.statusOk ?? '' }
    case 'unavailable':
      return { label: t('quota.status.unavailable'), className: css.statusUnavailable ?? '' }
    case 'rate-limited':
      return { label: t('quota.status.rateLimited'), className: css.statusRateLimited ?? '' }
    case 'error':
      return { label: t('quota.status.error'), className: css.statusError ?? '' }
  }
}

function formatCredits(
  credits: HarnessQuotaCredits,
  t: (key: HarnessLocaleKey) => string,
): string {
  if (credits.unlimited === true) return t('quota.creditsUnlimited')
  if (credits.balance !== undefined) {
    return t('quota.creditsBalance').replace('{balance}', credits.balance)
  }
  if (credits.used !== undefined && credits.limit !== undefined) {
    return t('quota.creditsUsage')
      .replace('{used}', credits.used)
      .replace('{limit}', credits.limit)
  }
  return t('quota.creditsEnabled')
}

function groupWindows(
  windows: readonly HarnessQuotaWindow[],
): readonly { readonly group: string | undefined; readonly items: readonly HarnessQuotaWindow[] }[] {
  const groups: { group: string | undefined; items: HarnessQuotaWindow[] }[] = []
  for (const win of windows) {
    const existing = groups.find(entry => entry.group === win.group)
    if (existing !== undefined) {
      existing.items.push(win)
    } else {
      groups.push({ group: win.group, items: [win] })
    }
  }
  return groups
}

/**
 * Render read-only quota cards for all external harnesses.
 *
 * @param props - Quota statuses, layout density, locale translator, and optional clock.
 * @returns Grid or vertical stack of quota cards.
 */
export function HarnessQuotaCards({ items, variant, t, now }: HarnessQuotaCardsProps) {
  if (items.length === 0) {
    return <div className={css.empty}>{t('quota.empty')}</div>
  }

  const refNow = now ?? Date.now()
  const compact = variant === 'compact'

  return (
    <div className={compact ? css.cardsCompact : css.cards} data-harness-quota-cards={variant}>
      {items.map((item) => {
        const pill = statusMeta(item.status, t)
        const grouped = groupWindows(item.windows)
        return (
          <article
            key={item.harness}
            className={compact ? `${css.card} ${css.cardCompact}` : css.card}
            data-harness-quota-card={item.harness}
            data-quota-status={item.status}
          >
            <div className={css.cardHeader}>
              <div className={css.agentIdentity}>
                <HarnessIcon harness={item.harness} size={15} />
                <span className={css.agentName}>{item.name}</span>
                {item.plan !== undefined ? (
                  <span className={css.planBadge}>{item.plan}</span>
                ) : null}
              </div>
              <span className={`${css.statusPill} ${pill.className}`}>{pill.label}</span>
            </div>

            {grouped.map((entry, idx) => (
              <div key={entry.group ?? `default-${idx}`} className={css.group}>
                {entry.group !== undefined ? (
                  <div className={css.groupTitle}>{entry.group}</div>
                ) : null}
                {entry.items.map((win) => {
                  const resetLabel = formatQuotaReset(win.resetAt, t, refNow)
                  const exactResetTitle = win.resetAt !== undefined
                    ? new Date(win.resetAt).toLocaleString()
                    : undefined
                  const pct = Math.max(0, Math.min(100, win.remainingPercent))
                  return (
                    <div key={win.id} className={css.windowRow} data-quota-window={win.id}>
                      <div className={css.windowTop}>
                        <span className={css.windowLabel} title={win.detail ?? win.label}>
                          {win.label}
                        </span>
                        <span className={css.windowPercent}>
                          {t('quota.remaining').replace('{percent}', formatPercent(pct))}
                        </span>
                      </div>
                      <div
                        className={css.barTrack}
                        role="progressbar"
                        aria-valuenow={Math.round(pct)}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={win.label}
                      >
                        <div
                          className={`${css.barFill} ${barToneClass(pct)}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      {resetLabel !== undefined ? (
                        <div className={css.windowReset} title={exactResetTitle}>
                          {resetLabel}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            ))}

            {item.credits !== undefined && item.credits.enabled ? (
              <div className={css.creditsLine}>{formatCredits(item.credits, t)}</div>
            ) : null}

            {item.message !== undefined ? (
              <div className={css.message}>{item.message}</div>
            ) : null}
          </article>
        )
      })}
    </div>
  )
}
