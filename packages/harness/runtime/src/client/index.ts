/**
 * Browser entry of the independent multi-harness plugin.
 *
 * Mounts the generated `harness` Remote contribution directly via
 * `ctx.remote.$mount()` (without modifying `packages/api/remotes`), registers
 * localized copy, and contributes UI into upstream Cordis slots:
 * - `conversation.hero.agentPreset` (priority -10): HarnessChip + conditional Standard preset chip
 * - `conversation.input.model` (priority -10): per-harness model selector
 * - `conversation.session.header.actions` (order -10): external harness header badge
 *
 * @module @deepseek-ai/dsh-harness-runtime/client
 */

import { createElement } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { presetDisplayText } from '@deepseek-ai/dsh-agent-preset-registry/display'
import type { PresetDisplaySource } from '@deepseek-ai/dsh-agent-preset-registry/types'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import remote from '@deepseek-ai/dsh-harness-runtime/remote'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { HarnessBrandMark, HarnessBrandName, HarnessHeroBrandMark } from './HarnessBrand.tsx'
import { HarnessHeaderBadge, type HarnessHeaderBadgeInjected } from './HarnessHeaderBadge.tsx'
import {
  HarnessHeroControls,
  type HarnessHeroInjected,
  type StandardPresetChoice,
} from './HarnessHeroControls.tsx'
import { HarnessModelSelect, type HarnessModelSelectInjected } from './HarnessModelSelect.tsx'
import { HarnessOnboardingModal, type HarnessOnboardingInjected } from './HarnessOnboardingModal.tsx'
import {
  HarnessQuotaSettingsSection,
  type HarnessQuotaSettingsSectionInjected,
} from './HarnessQuotaSettingsSection.tsx'
import {
  HarnessQuotaSidebarButton,
  type HarnessQuotaSidebarInjected,
} from './HarnessQuotaSidebarButton.tsx'
import { HarnessSessionHoverBadge, HarnessSessionRowIcon, type HarnessSessionRowInjected } from './HarnessSessionRowIcon.tsx'
import { HarnessSettingsSection, type HarnessSettingsSectionInjected } from './HarnessSettingsSection.tsx'
import { LocalConversationsSection, type LocalConversationsSectionInjected } from './LocalConversationsSection.tsx'
import { IconGaugeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { de, en, es, fr, HARNESS_LOCALE_NS, ja, pt, ru, zh } from './locales.ts'
import { HarnessClientStore } from './store.ts'

export { HarnessClientStore, STAGED_HARNESS_STORAGE_KEY } from './store.ts'
export type { HarnessCatalogEntry, HarnessClientState } from './store.ts'

/** Required Client services before mounting the `harness` Remote contribution. */
export const inject = ['remote', 'slots', 'locale', 'sessions', 'uiWorkspace', 'conversation', 'modelDirectories']

function registerUi(ctx: ClientContext): void {
  ctx.effect(
    () => ctx.locale.register(HARNESS_LOCALE_NS, { zh, en, ja, es, fr, de, ru, pt }),
    'harness-runtime: dictionaries',
  )

  const clientStore = new HarnessClientStore(ctx)
  ctx.effect(() => () => { clientStore.dispose() }, 'harness-runtime: store')
  void clientStore.loadHarnesses()
  void clientStore.loadAllSessionHarnesses()
  ctx.effect(() => clientStore.watchNewSessions(), 'harness-runtime: watch new sessions')
  ctx.effect(() => clientStore.watchEnvironments(), 'harness-runtime: watch environments')
  ctx.effect(() => clientStore.watchModels(), 'harness-runtime: watch models')
  ctx.effect(() => clientStore.watchQuotas(), 'harness-runtime: watch quotas')

  const loadStandardPresets = async (): Promise<readonly StandardPresetChoice[]> => {
    const presetsRemote = ctx.get('remote:agentPresets') as {
      list?: () => Promise<{
        ok: boolean
        value?: {
          presets?: readonly PresetDisplaySource[]
        }
      }>
    } | undefined
    if (presetsRemote?.list === undefined) return []
    const res = await presetsRemote.list()
    if (!res.ok || res.value?.presets === undefined) return []
    const presetT = ctx.locale.bind('settings.agentPreset')
    return res.value.presets.map((entry) => {
      const display = presetDisplayText(entry, presetT)
      return {
        id: entry.id,
        name: display.name,
        ...(display.description === undefined ? {} : { description: display.description }),
      }
    })
  }

  const selectStandardPreset = async (
    presetId: string,
    sessionId: SessionId | undefined,
    workspaceId: WorkspaceId | undefined,
  ): Promise<void> => {
    if (sessionId !== undefined && workspaceId !== undefined) {
      await ctx.sessions.create({ sessionId, workspaceId, agentPreset: presetId })
      return
    }
    ctx.uiWorkspace.startSession(workspaceId, { clearPreviousDraft: false, agentPreset: presetId })
  }

  ctx.slots.inject('conversation.hero.agentPreset', () => ctx.slots.register({
    name: 'conversation.hero.agentPreset',
    priority: -10,
    locale: HARNESS_LOCALE_NS,
    inject: (): HarnessHeroInjected => ({
      hooks: { harnessState: clientStore.store },
      loadHarnesses: () => clientStore.loadHarnesses(),
      ensureSessionHarness: async (id) => { await clientStore.ensureSessionHarness(id) },
      maybePromoteBlank: (id, wsId, isBlank) => clientStore.maybePromoteBlankSession(id, wsId, isBlank),
      selectHarness: (harness, id, wsId) => clientStore.selectHarness(harness, id, wsId),
      loadStandardPresets,
      selectStandardPreset,
    }),
  }, HarnessHeroControls))

  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'agent-preset',
    priority: -10,
    order: -10,
    locale: HARNESS_LOCALE_NS,
    inject: (): HarnessHeaderBadgeInjected => ({
      hooks: { harnessState: clientStore.store },
      ensureSessionHarness: async (id) => { await clientStore.ensureSessionHarness(id) },
      loadStandardPresets,
    }),
  }, HarnessHeaderBadge))

  ctx.slots.inject('conversation.input.model', () => ctx.slots.register({
    name: 'conversation.input.model',
    priority: -10,
    locale: HARNESS_LOCALE_NS,
    inject: (sessionId): HarnessModelSelectInjected => {
      const directory = ctx.modelDirectories.directoryFor(sessionId)
      const available = ctx.sessions.subagentAddress(sessionId) === undefined
      return {
        hooks: { harnessState: clientStore.store },
        available,
        standardDirectory: directory.store,
        loadStandard: () => {
          if (available) directory.load().catch(() => {})
        },
        selectStandard: (selection: ModelSelection) => available
          ? directory.select(selection)
          : Promise.resolve(undefined),
        ensureSessionHarness: async (id) => { await clientStore.ensureSessionHarness(id) },
        refreshExternalModels: async (harness) => { await clientStore.refreshModels(harness) },
        selectExternalModel: (id, model, effort) => clientStore.selectModel(id, model, effort),
      }
    },
  }, HarnessModelSelect))

  const recheckEnvironments = () => clientStore.recheckEnvironments()
  const refreshQuotas = () => clientStore.refreshQuotas()
  const saveConfig = (update: Parameters<typeof ctx.remote.harness.saveConfig>[0]) =>
    clientStore.saveHarnessConfig(update)
  const resetConfig = (harness: string) => clientStore.resetHarnessConfig(harness)
  const getOnboardingState = async () => {
    const res = await ctx.remote.harness.getOnboardingState()
    if (!res.ok) throw new Error(res.error.message)
    return res.value
  }
  const completeOnboarding = async () => {
    const res = await ctx.remote.harness.completeOnboarding()
    if (!res.ok) throw new Error(res.error.message)
    return res.value
  }

  // Clean brand marks & name without the local-build version pill or upstream DeepSeek whale.
  ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({
    name: 'sidebar.brand.mark',
    priority: -10,
  }, HarnessBrandMark))

  ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({
    name: 'sidebar.brand.name',
    priority: -10,
    locale: HARNESS_LOCALE_NS,
  }, HarnessBrandName))

  ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({
    name: 'conversation.hero.brand.mark',
    priority: -10,
  }, HarnessHeroBrandMark))

  ctx.slots.inject('sidebar.session.row.identity', () => ctx.slots.register({
    name: 'sidebar.session.row.identity',
    id: 'harness-agent',
    order: 10,
    locale: HARNESS_LOCALE_NS,
    inject: (): HarnessSessionRowInjected => ({
      hooks: { harnessState: clientStore.store },
    }),
  }, HarnessSessionRowIcon))

  ctx.slots.inject('sidebar.session.row.hover', () => ctx.slots.register({
    name: 'sidebar.session.row.hover',
    id: 'harness-agent',
    order: 10,
    locale: HARNESS_LOCALE_NS,
    inject: (): HarnessSessionRowInjected => ({
      hooks: { harnessState: clientStore.store },
    }),
  }, HarnessSessionHoverBadge))

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'harnesses',
    order: 15,
    label: () => ctx.locale.bind(HARNESS_LOCALE_NS)('settings.nav'),
    locale: HARNESS_LOCALE_NS,
    inject: (): HarnessSettingsSectionInjected => ({
      hooks: { harnessState: clientStore.store },
      recheckEnvironments,
      saveConfig,
      resetConfig,
    }),
  }, HarnessSettingsSection))

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'harness-quotas',
    order: 15.5,
    label: () => ctx.locale.bind(HARNESS_LOCALE_NS)('quota.nav'),
    locale: HARNESS_LOCALE_NS,
    inject: (): HarnessQuotaSettingsSectionInjected => ({
      hooks: { harnessState: clientStore.store },
      refreshQuotas,
    }),
  }, HarnessQuotaSettingsSection))

  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon',
    id: 'harness-quotas',
  }, ({ size }) => createElement(IconGaugeOutlineRegular, { size })))

  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'harness-quotas',
    order: 20,
    locale: HARNESS_LOCALE_NS,
    inject: (): HarnessQuotaSidebarInjected => ({
      hooks: { harnessState: clientStore.store },
      refreshQuotas,
    }),
  }, HarnessQuotaSidebarButton))

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'local-conversations',
    order: 16,
    label: () => ctx.locale.bind(HARNESS_LOCALE_NS)('history.title'),
    locale: HARNESS_LOCALE_NS,
    inject: (): LocalConversationsSectionInjected => ({
      listNative: async () => {
        const result = await ctx.remote.harness.nativeHistory()
        if (!result.ok) throw result.error
        return result.value
      },
      importNative: async (key, workspaceId) => {
        const result = await ctx.remote.harness.followNative(key, workspaceId)
        if (!result.ok) throw result.error
        await Promise.all([ctx.sessions.refresh(), clientStore.loadAllSessionHarnesses()])
        ctx.uiWorkspace.openSession(result.value)
      },
      openNative: async (id) => {
        await ctx.sessions.refresh()
        ctx.uiWorkspace.openSession(id)
      },
    }),
  }, LocalConversationsSection))

  ctx.slots.inject('settings.onboarding', () => ctx.slots.register({
    name: 'settings.onboarding',
    id: 'harness-setup',
    order: -200,
    locale: HARNESS_LOCALE_NS,
    inject: (): HarnessOnboardingInjected => ({
      hooks: { harnessState: clientStore.store },
      getOnboardingState,
      completeOnboarding,
      recheckEnvironments,
      saveConfig,
      resetConfig,
    }),
  }, HarnessOnboardingModal))
}

/**
 * Mount the generated `harness` Remote contribution, then register the browser UI.
 * @param ctx - Client root context.
 * @returns disposer tearing down UI before Remote.
 */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  const unmountRemote = await ctx.remote.$mount(remote)
  const ui = ctx.inject(['remote:harness', 'slots', 'locale', 'sessions', 'uiWorkspace', 'conversation', 'modelDirectories'], registerUi)
  try {
    await ui
  } catch (error) {
    await ui.dispose()
    await unmountRemote()
    throw error
  }
  return async () => {
    await ui.dispose()
    await unmountRemote()
  }
}
