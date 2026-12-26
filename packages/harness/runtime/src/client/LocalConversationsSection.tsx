/**
 * Settings section (`settings.section`, id: `'local-conversations'`) listing
 * ACP conversations that can be forked into Mesh.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/LocalConversationsSection
 */

import { useState } from 'react'
import { IconRefreshOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { NativeLibrary } from '../types.ts'
import { HarnessIcon } from './HarnessIcon.tsx'
import css from './HarnessSettingsSection.module.css'

/** Registration-side business face for the Settings -> Local conversations section. */
export interface LocalConversationsSectionInjected {
  listNative: () => Promise<NativeLibrary>
  importNative: (key: string, workspace: WorkspaceId) => Promise<void>
  openNative: (id: SessionId) => Promise<void>
}

export type LocalConversationsSectionProps =
  PropsRuntime<'settings.section'>
  & PropsLocale<'harnessRuntime'>
  & InjectFace<LocalConversationsSectionInjected>

/**
 * Render local native conversations with destination selection and fork import actions.
 *
 * @param props - Slot runtime, locale translator, and host import callbacks.
 * @returns Settings section element.
 */
export function LocalConversationsSection({ listNative, importNative, openNative, t }: LocalConversationsSectionProps) {
  const [library, setLibrary] = useState<NativeLibrary>()
  const [search, setSearch] = useState('')
  const [destinations, setDestinations] = useState<Record<string, string>>({})
  const [status, setStatus] = useState<'idle' | 'loading' | 'done' | 'error'>('idle')
  const busy = status === 'loading'
  const scan = async (action?: () => Promise<void>, opening = false) => {
    setStatus('loading')
    try {
      await action?.()
      setLibrary(await listNative())
      setStatus(opening ? 'done' : 'idle')
    } catch {
      setStatus('error')
    }
  }
  const query = search.toLowerCase().trim()
  const rows = library?.threads.filter(row =>
    [row.title, row.cwd, row.harness.replace('-', ' ')].some(field => field.toLowerCase().includes(query)))
  return <section className={css.section} data-native-history="">
    <div className={css.header}>
      <div className={css.headingGroup}>
        <h2 className={css.title}>{t('history.title')}</h2>
        <p className={css.intro}>{t('history.intro')}</p>
        <p className={css.intro}>{t('history.privacy')}</p>
      </div>
      <button type="button" disabled={busy} className={css.refreshBtn} onClick={() => { void scan() }}>
        <IconRefreshOutlineRegular size={14} />{library ? t('history.refresh') : t('history.scan')}
      </button>
    </div>
    <div role="status" className={css.intro}>
      {busy && t('history.loading')}
      {status === 'done' && t('history.done')}
      {status === 'error' && t('history.error')}
      {status === 'idle' && !!library?.unavailable?.length && t('history.skipped', { names: library.unavailable.join(', ') })}
    </div>
    <div className={css.history}>
      {library && <input className={css.field} type="search" aria-label={t('history.search')} placeholder={t('history.search')}
        value={search} onChange={(e) => { setSearch(e.target.value) }} />}
      {rows?.length === 0 && <p className={css.intro}>{t('history.empty')}</p>}
      <div className={css.records}>
        {library && rows?.map((row) => {
          const selected = destinations[row.key] ?? library.workspaces.find(w => w.path === row.cwd)?.id ?? ''
          const target = library.workspaces.find(w => w.id === selected)
          const id = row.sessionId
          return <div className={css.record} key={row.key}>
            <HarnessIcon harness={row.harness} size={16} />
            <div className={css.source}>
              <div className={css.subject} title={row.title}>{row.title}</div>
              <div className={css.subject} title={row.cwd}>
                {row.harness} · {row.updatedAt !== undefined && new Date(row.updatedAt).toLocaleDateString()} {row.cwd}
              </div>
            </div>
            {id ? <>
              <button type="button" className={css.refreshBtn} disabled={busy}
                onClick={() => { void scan(() => openNative(id), true) }}>{t('history.open')}</button>
            </> : <>
              <select className={css.field} aria-label={t('history.choose')} value={selected} disabled={busy}
                onChange={(e) => { setDestinations({ ...destinations, [row.key]: e.target.value }) }}>
                <option value="">{t('history.choose')}</option>
                {library.workspaces.map(w => <option value={w.id} key={w.id}>{w.title} · {w.path}</option>)}
              </select>
              <button type="button" className={css.refreshBtn} disabled={busy || !target}
                onClick={() => { if (target) void scan(() => importNative(row.key, target.id), true) }}>{t('history.follow')}</button>
            </>}
          </div>
        })}
      </div>
    </div>
  </section>
}
