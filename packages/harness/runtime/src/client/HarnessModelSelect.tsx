/**
 * Composer model selector registered on `conversation.input.model` (priority -10).
 *
 * - For external harness Sessions (Claude Code, Codex, Antigravity), reads the
 *   Host-cached catalog streamed by the model-catalog heartbeat and submits
 *   selections through `ctx.remote.harness.selectModel(...)` without touching
 *   `ctx.llm`. Retrying a failed catalog requests one fresh probe.
 * - For Standard Sessions, delegates to `ctx.modelDirectories.directoryFor(sessionId)`
 *   from `@deepseek-ai/dsh-client-ui-model-selection/client`.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessModelSelect
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { IconChevronDownOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { HarnessClientState } from './store.ts'
import css from './HarnessUi.module.css'

/** Registration-side business face for the unified composer model selector. */
export interface HarnessModelSelectInjected {
  hooks: {
    harnessState: SnapshotStore<HarnessClientState>
  }
  available: boolean
  standardDirectory: SnapshotStore<ModelDirectoryState>
  loadStandard: () => void
  selectStandard: (selection: ModelSelection) => Promise<unknown>
  ensureSessionHarness: (sessionId: SessionId) => Promise<void>
  refreshExternalModels: (harness: string) => Promise<void>
  selectExternalModel: (sessionId: SessionId, model: string, effort?: string) => Promise<boolean>
}

export type HarnessModelSelectProps =
  PropsRuntime<'conversation.input.model'>
  & PropsLocale<'harnessRuntime'>
  & InjectFace<HarnessModelSelectInjected>

const STANDARD_SEPARATOR = '\0'

/** Render the composer model selector for both external harnesses and Standard sessions. */
export function HarnessModelSelect({
  sessionId,
  locked,
  available,
  standardDirectory,
  loadStandard,
  selectStandard,
  useSessions,
  useHarnessState,
  ensureSessionHarness,
  refreshExternalModels,
  selectExternalModel,
  t,
}: HarnessModelSelectProps) {
  const [effortOpen, setEffortOpen] = useState(false)
  const [open, setOpen] = useState(false)
  const harnessState = useHarnessState(snapshot => snapshot)
  const standardState = useSyncExternalStore(
    fn => standardDirectory.subscribe(fn),
    () => standardDirectory.getSnapshot(),
  )

  const sessionModelProjection = useSessions((snapshot) => {
    const next = snapshot.byId[sessionId]?.projectionValues?.modelSelection?.next
    if (next === undefined || next === null) return undefined
    return next
  })

  useEffect(() => {
    void ensureSessionHarness(sessionId)
  }, [sessionId, ensureSessionHarness])

  const info = harnessState.sessionHarness[sessionId]
  const harnessId = info?.harness
  const isExternal = harnessId !== undefined && harnessId !== 'standard'

  useEffect(() => {
    if (!isExternal && harnessId === 'standard' && available) {
      loadStandard()
    }
  }, [isExternal, harnessId, available, loadStandard])

  const closeMenu = useCallback((): void => { setOpen(false) }, [])
  const handleSelectExternal = useCallback((modelId: string): void => {
    setOpen(false)
    if (modelId === '__empty__') return
    void selectExternalModel(sessionId, modelId)
  }, [selectExternalModel, sessionId])
  const handleSelectStandard = useCallback((key: string): void => {
    setOpen(false)
    if (key === '__empty__') return
    const sep = key.indexOf(STANDARD_SEPARATOR)
    if (sep === -1) return
    const provider = key.slice(0, sep)
    const model = key.slice(sep + 1)
    void selectStandard({ provider, model })
  }, [selectStandard])

  const catalog = harnessId === undefined ? undefined : harnessState.catalogs[harnessId]
  const models = catalog?.data?.models ?? []
  const currentModelId = sessionModelProjection && sessionModelProjection.provider === harnessId
    ? sessionModelProjection.model
    : catalog?.data?.defaultModel ?? models[0]?.id
  const currentModel = models.find(m => m.id === currentModelId)
  const closeEffort = useCallback(() => { setEffortOpen(false) }, [])
  const selectEffort = useCallback((id: string) => {
    setEffortOpen(false)
    if (currentModel) void selectExternalModel(sessionId, currentModel.id, id)
  }, [currentModel, selectExternalModel, sessionId])

  if (!available) return null

  if (isExternal) {
    const status = catalog?.status ?? 'loading'
    const nameCounts = new Map<string, number>()
    for (const m of models) {
      nameCounts.set(m.name, (nameCounts.get(m.name) ?? 0) + 1)
    }
    const formatModelName = (m: (typeof models)[number]): string => (
      (nameCounts.get(m.name) ?? 0) > 1 && m.id !== m.name ? `${m.name} (${m.id})` : m.name
    )
    const efforts = currentModel?.reasoning?.efforts ?? []
    const effort = sessionModelProjection?.provider === harnessId ? sessionModelProjection.reasoningEffort : undefined
    const currentEffort = effort ?? currentModel?.reasoning?.defaultEffort
    const triggerLabel = status === 'loading' && currentModel === undefined
      ? t('model.loading')
      : currentModel !== undefined
        ? formatModelName(currentModel)
        : currentModelId ?? t('model.empty')

    const items = models.map((m) => {
      const displayName = formatModelName(m)
      return {
        id: m.id,
        label: m.description !== undefined && m.description.trim() !== ''
          ? (
            <span className={css.modelItem}>
              <span className={css.modelItemName}>{displayName}</span>
              <span className={css.modelItemDesc}>{m.description}</span>
            </span>
          )
          : displayName,
      }
    })

    return (<>
      <Menu
        open={open}
        onClose={closeMenu}
        items={items.length > 0 && !catalog?.error ? items : [{
          id: '__empty__',
          label: (
            <span className={css.menuEmpty}>
              {catalog?.error ?? (status === 'loading' ? t('model.loading') : t('model.empty'))}
              {status === 'error' ? (
                <button
                  type="button"
                  className={css.retryBtn}
                  onClick={(e) => {
                    e.stopPropagation()
                    void refreshExternalModels(harnessId)
                  }}
                >
                  {t('model.retry')}
                </button>
              ) : null}
            </span>
          ),
          disabled: true,
        }, ...items]}
        selectedId={currentModelId}
        onSelect={handleSelectExternal}
        align="end"
        portal
        anchor={(
          <button
            type="button"
            className={css.modelTrigger}
            disabled={locked}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={t('model.selectLabel')}
            data-harness-model-select={harnessId}
            onClick={() => {
              setEffortOpen(false)
              setOpen(v => !v)
            }}
          >
            <span className={css.modelName}>{triggerLabel}</span>
            <IconChevronDownOutlineRegular size={12} className={css.chevron} />
          </button>
        )}
      />
      {currentModel && efforts.length > 0 && <Menu
        open={effortOpen}
        onClose={closeEffort}
        items={efforts.map(item => ({ id: item.id, label: item.name }))}
        selectedId={currentEffort}
        onSelect={selectEffort}
        align="end"
        portal
        anchor={(
          <button type="button" className={css.modelTrigger} disabled={locked}
            aria-haspopup="menu" aria-expanded={effortOpen} aria-label={t('model.effortLabel')}
            data-harness-effort-select={harnessId}
            onClick={() => {
              setOpen(false)
              setEffortOpen(value => !value)
            }}>
            <span className={css.effortCaption}>{efforts.find(item => item.id === currentEffort)?.name ?? t('model.effortDefault')}</span>
            <IconChevronDownOutlineRegular size={12} className={css.chevron} />
          </button>
        )}
      />}
    </>)
  }

  // Standard DSH session path: read directly from ui-model-selection's ModelDirectory.
  const standardItems: { id: string; label: string }[] = []
  let activeName: string | undefined
  const current = standardState.current
  for (const group of standardState.groups) {
    for (const model of group.models) {
      const id = `${group.id}${STANDARD_SEPARATOR}${model.id}`
      const name = typeof model.name === 'string' ? model.name : model.id
      standardItems.push({ id, label: name })
      if (current !== null && current.provider === group.id && current.model === model.id) {
        activeName = name
      }
    }
  }
  const selectedKey = current === null ? undefined : `${current.provider}${STANDARD_SEPARATOR}${current.model}`
  const standardLabel = standardState.status === 'loading' && activeName === undefined
    ? t('model.loading')
    : activeName ?? current?.model ?? t('model.empty')

  return (
    <Menu
      open={open}
      onClose={closeMenu}
      items={standardItems.length > 0 ? standardItems : [{
        id: '__empty__',
        label: <span className={css.menuEmpty}>{t('model.standardEmpty')}</span>,
        disabled: true,
      }]}
      selectedId={selectedKey}
      onSelect={handleSelectStandard}
      align="end"
      portal
      anchor={(
        <button
          type="button"
          className={css.modelTrigger}
          disabled={locked}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t('model.selectLabel')}
          data-harness-model-select="standard"
          onClick={() => {
            if (!open) loadStandard()
            setOpen(v => !v)
          }}
        >
          <span className={css.modelName}>{standardLabel}</span>
          {current?.reasoningEffort !== undefined ? (
            <span className={css.effortCaption}>{current.reasoningEffort}</span>
          ) : null}
          <IconChevronDownOutlineRegular size={12} className={css.chevron} />
        </button>
      )}
    />
  )
}
