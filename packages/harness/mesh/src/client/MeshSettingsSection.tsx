/**
 * Settings section (`settings.section`, id: `'mesh'`) for DSH Mesh limits,
 * idle worker release, and sidebar layout preferences.
 *
 * @module @deepseek-ai/dsh-harness-mesh/client/MeshSettingsSection
 */

import { type JSX, useCallback, useEffect, useState } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { MeshBrowserMode, MeshConfig, MeshConfigUpdate, MeshSidebarLayout } from '../types.ts'
import css from './MeshSettingsSection.module.css'

/** Registration-side business face injected into {@link MeshSettingsSection}. */
export interface MeshSettingsSectionInjected {
  getConfig: () => Promise<MeshConfig>
  saveConfig: (update: MeshConfigUpdate) => Promise<MeshConfig>
}

export type MeshSettingsSectionProps =
  PropsRuntime<'settings.section'>
  & PropsLocale<'harnessMesh'>
  & InjectFace<MeshSettingsSectionInjected>

/** Render the DSH Mesh orchestration Settings section. */
export function MeshSettingsSection({ getConfig, saveConfig, t }: MeshSettingsSectionProps) {
  const [config, setConfig] = useState<MeshConfig | null>(null)
  const [saving, setSaving] = useState(false)
  const [savedNotice, setSavedNotice] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void getConfig().then(
      (loaded) => {
        if (!cancelled) setConfig(loaded)
      },
      (err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      },
    )
    return () => { cancelled = true }
  }, [getConfig])

  const persist = async (update: MeshConfigUpdate): Promise<void> => {
    setSaving(true)
    setSavedNotice(false)
    setError(null)
    try {
      const next = await saveConfig(update)
      setConfig(next)
      setSavedNotice(true)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleEnabledChange = useCallback((checked: boolean): void => {
    setConfig(prev => (prev === null ? prev : { ...prev, enabled: checked }))
  }, [])

  const handleBrowserEnabledChange = useCallback((checked: boolean): void => {
    setConfig(prev => (prev === null ? prev : {
      ...prev,
      browser: { ...prev.browser, enabled: checked },
    }))
  }, [])

  const handleBrowserHeadlessChange = useCallback((checked: boolean): void => {
    setConfig(prev => (prev === null ? prev : {
      ...prev,
      browser: { ...prev.browser, headless: checked },
    }))
  }, [])

  let browserModeFields: JSX.Element | null = null
  if (config !== null) {
    if (config.browser.mode === 'sidebar' || config.browser.mode === 'launch') {
      browserModeFields = (
        <>
          {config.browser.mode === 'launch' ? (
            <div className={css.row}>
              <div className={css.rowText}>
                <span className={css.label}>{t('settings.browserHeadlessLabel')}</span>
                <span className={css.help}>{t('settings.browserHeadlessHelp')}</span>
              </div>
              <Switch
                checked={config.browser.headless}
                label={t('settings.browserHeadlessLabel')}
                disabled={saving || !config.browser.enabled}
                onChange={handleBrowserHeadlessChange}
              />
            </div>
          ) : null}

          <div className={css.fieldRow}>
            <label className={css.label} htmlFor="mesh-browser-executable">{t('settings.browserExecutableLabel')}</label>
            <span className={css.help}>{t('settings.browserExecutableHelp')}</span>
            <input
              id="mesh-browser-executable"
              type="text"
              className={css.textInput}
              value={config.browser.executablePath ?? ''}
              placeholder={t('settings.browserExecutablePlaceholder')}
              disabled={saving || !config.browser.enabled}
              onChange={(e) => {
                setConfig({
                  ...config,
                  browser: { ...config.browser, executablePath: e.target.value },
                })
              }}
            />
          </div>
        </>
      )
    } else {
      browserModeFields = (
        <div className={css.fieldRow}>
          <label className={css.label} htmlFor="mesh-browser-endpoint">{t('settings.browserEndpointLabel')}</label>
          <span className={css.help}>{t('settings.browserEndpointHelp')}</span>
          <input
            id="mesh-browser-endpoint"
            type="text"
            className={css.textInput}
            value={config.browser.endpoint ?? ''}
            placeholder={t('settings.browserEndpointPlaceholder')}
            disabled={saving || !config.browser.enabled}
            onChange={(e) => {
              setConfig({
                ...config,
                browser: { ...config.browser, endpoint: e.target.value },
              })
            }}
          />
        </div>
      )
    }
  }

  const statusText = savedNotice ? t('settings.saved') : ''
  const saveLabel = saving ? t('settings.saving') : t('settings.save')

  return (
    <section className={css.section} data-mesh-settings-section="">
      <div className={css.header}>
        <h2 className={css.title}>{t('settings.title')}</h2>
        <p className={css.intro}>{t('settings.intro')}</p>
      </div>

      {error !== null ? <div className={css.errorBox}>{error}</div> : null}

      {config === null ? (
        <div className={css.loading}>{t('settings.loading')}</div>
      ) : (
        <div className={css.card}>
          <div className={css.row}>
            <div className={css.rowText}>
              <span className={css.label}>{t('settings.enabledLabel')}</span>
              <span className={css.help}>{t('settings.enabledHelp')}</span>
            </div>
            <Switch
              checked={config.enabled}
              label={t('settings.enabledLabel')}
              disabled={saving}
              onChange={handleEnabledChange}
            />
          </div>

          <div className={css.row}>
            <div className={css.rowText}>
              <label className={css.label} htmlFor="mesh-max-active">{t('settings.maxActiveLabel')}</label>
              <span className={css.help}>{t('settings.maxActiveHelp')}</span>
            </div>
            <input
              id="mesh-max-active"
              type="number"
              min={1}
              max={64}
              className={css.numberInput}
              value={config.maxActiveWorkers}
              disabled={saving}
              onChange={(e) => {
                const parsed = Number(e.target.value)
                if (Number.isFinite(parsed)) {
                  setConfig({ ...config, maxActiveWorkers: parsed })
                }
              }}
            />
          </div>

          <div className={css.row}>
            <div className={css.rowText}>
              <label className={css.label} htmlFor="mesh-max-depth">{t('settings.maxDepthLabel')}</label>
              <span className={css.help}>{t('settings.maxDepthHelp')}</span>
            </div>
            <input
              id="mesh-max-depth"
              type="number"
              min={0}
              max={8}
              className={css.numberInput}
              value={config.maxDepth}
              disabled={saving}
              onChange={(e) => {
                const parsed = Number(e.target.value)
                if (Number.isFinite(parsed)) {
                  setConfig({ ...config, maxDepth: parsed })
                }
              }}
            />
          </div>

          <div className={css.row}>
            <div className={css.rowText}>
              <label className={css.label} htmlFor="mesh-idle-release">{t('settings.idleReleaseLabel')}</label>
              <span className={css.help}>{t('settings.idleReleaseHelp')}</span>
            </div>
            <input
              id="mesh-idle-release"
              type="number"
              min={0}
              max={3600}
              className={css.numberInput}
              value={config.idleReleaseSeconds}
              disabled={saving}
              onChange={(e) => {
                const parsed = Number(e.target.value)
                if (Number.isFinite(parsed)) {
                  setConfig({ ...config, idleReleaseSeconds: parsed })
                }
              }}
            />
          </div>

          <div className={css.row}>
            <div className={css.rowText}>
              <label className={css.label} htmlFor="mesh-sidebar-layout">{t('settings.sidebarLayoutLabel')}</label>
              <span className={css.help}>{t('settings.sidebarLayoutHelp')}</span>
            </div>
            <select
              id="mesh-sidebar-layout"
              className={css.select}
              value={config.sidebarLayout}
              disabled={saving}
              onChange={(e) => {
                const value = e.target.value as MeshSidebarLayout
                setConfig({ ...config, sidebarLayout: value })
              }}
            >
              <option value="flat">{t('settings.layoutFlat')}</option>
              <option value="nested">{t('settings.layoutNested')}</option>
            </select>
          </div>

          <div className={css.divider} />

          <div className={css.subHeader}>
            <h3 className={css.subTitle}>{t('settings.browserTitle')}</h3>
            <p className={css.help}>{t('settings.browserIntro')}</p>
          </div>

          <div className={css.row}>
            <div className={css.rowText}>
              <span className={css.label}>{t('settings.browserEnabledLabel')}</span>
              <span className={css.help}>{t('settings.browserEnabledHelp')}</span>
            </div>
            <Switch
              checked={config.browser.enabled}
              label={t('settings.browserEnabledLabel')}
              disabled={saving}
              onChange={handleBrowserEnabledChange}
            />
          </div>

          <div className={css.row}>
            <div className={css.rowText}>
              <label className={css.label} htmlFor="mesh-browser-mode">{t('settings.browserModeLabel')}</label>
              <span className={css.help}>{t('settings.browserModeHelp')}</span>
            </div>
            <select
              id="mesh-browser-mode"
              className={css.select}
              value={config.browser.mode}
              disabled={saving || !config.browser.enabled}
              onChange={(e) => {
                const mode = e.target.value as MeshBrowserMode
                setConfig({
                  ...config,
                  browser: { ...config.browser, mode },
                })
              }}
            >
              <option value="sidebar">{t('settings.browserModeSidebar')}</option>
              <option value="launch">{t('settings.browserModeLaunch')}</option>
              <option value="attach">{t('settings.browserModeAttach')}</option>
            </select>
          </div>

          {browserModeFields}

          <div className={css.footer}>
            <span className={css.statusText}>{statusText}</span>
            <button
              type="button"
              className={css.saveBtn}
              disabled={saving}
              onClick={() => {
                void persist({
                  enabled: config.enabled,
                  maxActiveWorkers: config.maxActiveWorkers,
                  maxDepth: config.maxDepth,
                  idleReleaseSeconds: config.idleReleaseSeconds,
                  sidebarLayout: config.sidebarLayout,
                  browser: {
                    enabled: config.browser.enabled,
                    mode: config.browser.mode,
                    headless: config.browser.headless,
                    executablePath: config.browser.executablePath ?? '',
                    endpoint: config.browser.endpoint ?? '',
                  },
                })
              }}
            >
              {saveLabel}
            </button>
          </div>
        </div>
      )}

      <p className={css.attribution}>{t('settings.attribution')}</p>
    </section>
  )
}
