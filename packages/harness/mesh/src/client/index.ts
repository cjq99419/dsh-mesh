/**
 * Browser entry of DSH Mesh (`@deepseek-ai/dsh-harness-mesh/client`).
 *
 * Mounts the generated `mesh` Remote contribution via `ctx.remote.$mount()`
 * and contributes:
 * - `conversation.input.dock` (`id: 'mesh'`, `order: 10`): live MeshStatusDock
 * - `settings.section` (`id: 'mesh'`, `order: 16`): MeshSettingsSection
 *
 * @module @deepseek-ai/dsh-harness-mesh/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { GuideArtworkBrowser } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import remote from '@deepseek-ai/dsh-harness-mesh/remote'
import type { MeshBrowserActionRequest, MeshBrowserFrameEvent, MeshConfig, MeshConfigUpdate } from '../types.ts'
import {
  AGENT_BROWSER_TAB_ID,
  AGENT_BROWSER_TAB_KIND,
  AgentBrowserBody,
  AgentBrowserTitle,
  type AgentBrowserInjected,
} from './AgentBrowserTab.tsx'
import { de, en, es, fr, ja, MESH_LOCALE_NS, pt, ru, zh } from './locales.ts'
import { MeshSettingsSection, type MeshSettingsSectionInjected } from './MeshSettingsSection.tsx'
import { MeshStatusDock, type MeshStatusDockInjected } from './MeshStatusDock.tsx'
import { ResilientVoiceInput, type ResilientVoiceInputInjected } from './ResilientVoiceInput.tsx'
import { MeshClientStore } from './store.ts'
import { ContinuousRecording, readPreferredMicrophoneId, type VoiceCapture } from './voice-audio.ts'
import { resolveSpeechRemote, type SpeechReadiness } from './voice-types.ts'

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    /** Embedded live Agent Browser tab. */
    'agent-browser': Record<string, never>
  }
}

export { MeshClientStore } from './store.ts'
export type { MeshClientState } from './store.ts'

/** Required Client services before mounting the `mesh` Remote contribution. */
export const inject = ['remote', 'slots', 'locale', 'uiWorkspace']

const VOICE_BUNDLE_PACKAGE = '@deepseek-ai/dsh-experimental-voice-input-bundle'
const RESILIENT_VOICE_SLOT_PRIORITY = -10

function sleepOrAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}

function registerResilientVoiceInput(speechCtx: ClientContext): void {
  const speechRemote = resolveSpeechRemote(speechCtx.remote)
  if (speechRemote === undefined) return

  const readiness = createSnapshotStore<SpeechReadiness>({
    catalog: null,
    connected: false,
    error: null,
  })
  const captures = new Set<VoiceCapture>()

  speechCtx.effect(() => async () => {
    await Promise.all([...captures].map(capture => capture.dispose()))
  }, 'harness-mesh: voice captures cleanup')

  speechCtx.effect(() => {
    const abort = new AbortController()
    const isAborted = (): boolean => abort.signal.aborted
    void (async () => {
      while (!isAborted()) {
        try {
          for await (const snapshot of speechRemote.follow(abort.signal)) {
            if (isAborted()) break
            readiness.set({ catalog: snapshot, connected: true, error: null })
          }
          if (!isAborted()) {
            readiness.set({
              ...readiness.getSnapshot(),
              connected: false,
              error: 'Speech readiness stream ended',
            })
          }
        } catch (error: unknown) {
          if (!isAborted()) {
            readiness.set({
              ...readiness.getSnapshot(),
              connected: false,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
        if (isAborted()) break
        await sleepOrAbort(1500, abort.signal)
      }
    })()
    return () => { abort.abort() }
  }, 'harness-mesh: voice readiness stream')

  let openBundle: ((name: string) => void) | undefined
  const pluginNavigation = createSnapshotStore(false)
  speechCtx.inject(['pluginNavigation'], (scope) => {
    const candidate: unknown = Reflect.get(scope, 'pluginNavigation')
    const fn: unknown = typeof candidate === 'object' && candidate !== null
      ? Reflect.get(candidate, 'openBundle')
      : undefined
    if (typeof fn !== 'function') return
    scope.effect(() => {
      openBundle = (bundleName: string) => { fn.call(candidate, bundleName) }
      pluginNavigation.set(true)
      return () => {
        openBundle = undefined
        pluginNavigation.set(false)
      }
    }, 'harness-mesh: voice plugin navigation presence')
  })

  let openSignIn: (() => void) | undefined
  const accountSignIn = createSnapshotStore(false)
  speechCtx.inject(['accountSignIn'], (scope) => {
    const candidate: unknown = Reflect.get(scope, 'accountSignIn')
    const fn: unknown = typeof candidate === 'object' && candidate !== null
      ? Reflect.get(candidate, 'open')
      : undefined
    if (typeof fn !== 'function') return
    scope.effect(() => {
      openSignIn = () => { fn.call(candidate) }
      accountSignIn.set(true)
      return () => {
        openSignIn = undefined
        accountSignIn.set(false)
      }
    }, 'harness-mesh: voice account sign-in presence')
  })

  const actions: ResilientVoiceInputInjected = {
    hooks: { speechReadiness: readiness, pluginNavigation, accountSignIn },
    openSettings: () => { openBundle?.(VOICE_BUNDLE_PACKAGE) },
    signIn: () => { openSignIn?.() },
    createCapture: (segmenterOptions) => {
      const capture = new ContinuousRecording(
        () => { captures.delete(capture) },
        readPreferredMicrophoneId(),
        segmenterOptions,
      )
      captures.add(capture)
      return capture
    },
    transcribe: async (request, signal) => await speechRemote.transcribe(request, signal),
    configure: async (patch) => {
      const result = await speechRemote.configure(patch)
      if (!result.ok) throw result.error
    },
  }

  speechCtx.effect(
    () => speechCtx.slots.inject('conversation.input.activity', () => speechCtx.slots.register({
      name: 'conversation.input.activity',
      priority: RESILIENT_VOICE_SLOT_PRIORITY,
      locale: MESH_LOCALE_NS,
      inject: () => actions,
    }, ResilientVoiceInput)),
    'harness-mesh: resilient voice input slot',
  )
}

function registerUi(ctx: ClientContext): void {
  ctx.effect(
    () => ctx.locale.register(MESH_LOCALE_NS, { zh, en, ja, es, fr, de, ru, pt }),
    'harness-mesh: dictionaries',
  )

  const clientStore = new MeshClientStore(ctx)
  ctx.effect(() => () => { clientStore.dispose() }, 'harness-mesh: store')
  ctx.effect(() => clientStore.startTopologyWatch(), 'harness-mesh: topology stream')
  ctx.effect(
    () => ctx.uiWorkspace.registerSessionHierarchy(clientStore.hierarchyStore),
    'harness-mesh: sidebar hierarchy',
  )

  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'mesh',
    order: 10,
    locale: MESH_LOCALE_NS,
    inject: (): MeshStatusDockInjected => ({
      hooks: { meshState: clientStore.store },
      watchSession: id => clientStore.watchSession(id),
      openSession: (id) => { ctx.uiWorkspace.openSession(id) },
      unarchiveAndOpenSession: async (id) => {
        clientStore.clearActionError()
        try {
          await ctx.uiWorkspace.unarchiveSession(id)
          ctx.uiWorkspace.openSession(id)
        } catch (error: unknown) {
          clientStore.reportActionError(error instanceof Error ? error.message : String(error))
        }
      },
      archiveWorkerSessions: async (ids) => {
        if (ids.length === 0) return
        clientStore.clearActionError()
        const settled = await Promise.allSettled(ids.map(id => ctx.uiWorkspace.archiveSession(id)))
        const rejected = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected')
        if (rejected !== undefined) {
          const reason: unknown = rejected.reason
          clientStore.reportActionError(reason instanceof Error ? reason.message : String(reason))
        }
      },
      stopDispatch: id => clientStore.stopDispatch(id),
      detachDispatch: id => clientStore.detachDispatch(id),
    }),
  }, MeshStatusDock))

  const getConfig = async (): Promise<MeshConfig> => {
    const res = await ctx.remote.mesh.getConfig()
    if (!res.ok) throw new Error(res.error.message)
    return res.value
  }

  const saveConfig = async (update: MeshConfigUpdate): Promise<MeshConfig> => {
    const res = await ctx.remote.mesh.saveConfig(update)
    if (!res.ok) throw new Error(res.error.message)
    return res.value
  }

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'mesh',
    order: 16,
    label: () => ctx.locale.bind(MESH_LOCALE_NS)('settings.nav'),
    locale: MESH_LOCALE_NS,
    inject: (): MeshSettingsSectionInjected => ({
      getConfig,
      saveConfig,
    }),
  }, MeshSettingsSection))

  ctx.inject(['sidebarRight', 'sidebarRightTabs'], (sidebarCtx) => {
    const t = sidebarCtx.locale.bind(MESH_LOCALE_NS)
    sidebarCtx.effect(() => sidebarCtx.sidebarRightTabs.register({
      id: AGENT_BROWSER_TAB_ID,
      kind: AGENT_BROWSER_TAB_KIND,
      multiple: false,
      priority: 'extension',
      title: () => t('browser.tabTitle'),
      guide: [{
        id: 'open',
        order: 35,
        title: () => t('browser.guideTitle'),
        description: () => t('browser.guideDesc'),
        icon: GuideArtworkBrowser,
      }],
    }), 'harness-mesh: agent browser tab type')

    const subscribeBrowser = (
      sessionId: SessionId,
      onFrame: (frame: MeshBrowserFrameEvent) => void,
    ): (() => void) => {
      const abort = new AbortController()
      const isAborted = (): boolean => abort.signal.aborted
      const consume = async (): Promise<void> => {
        for await (const frame of sidebarCtx.remote.mesh.observeBrowser(sessionId, abort.signal)) {
          if (isAborted()) break
          onFrame(frame)
        }
      }
      void (async () => {
        while (!isAborted()) {
          try {
            await consume()
          } catch (_streamEnded: unknown) {
            // Reconnect briefly after transient stream errors while the tab stays open.
          }
          if (isAborted()) break
          await sleepOrAbort(1500, abort.signal)
        }
      })()
      return () => { abort.abort() }
    }

    const sendBrowserAction = async (
      sessionId: SessionId,
      action: MeshBrowserActionRequest,
    ): Promise<MeshBrowserFrameEvent> => {
      const res = await sidebarCtx.remote.mesh.browserAction(sessionId, action)
      if (!res.ok) throw new Error(res.error.message)
      return res.value
    }

    sidebarCtx.effect(() => sidebarCtx.slots.inject('sidebar.right.pane.tab', () => sidebarCtx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: AGENT_BROWSER_TAB_ID,
      locale: MESH_LOCALE_NS,
      inject: (sessionId): AgentBrowserInjected => ({
        sessionId,
        subscribe: onFrame => subscribeBrowser(sessionId, onFrame),
        sendAction: action => sendBrowserAction(sessionId, action),
      }),
    }, AgentBrowserBody)), 'harness-mesh: agent browser body')

    sidebarCtx.effect(() => sidebarCtx.slots.inject('sidebar.right.pane.tab.title', () => sidebarCtx.slots.register({
      name: 'sidebar.right.pane.tab.title',
      key: AGENT_BROWSER_TAB_ID,
      locale: MESH_LOCALE_NS,
    }, AgentBrowserTitle)), 'harness-mesh: agent browser title')

    sidebarCtx.effect(() => {
      const abort = new AbortController()
      const isAborted = (): boolean => abort.signal.aborted
      const consumeActivity = async (): Promise<void> => {
        for await (const event of sidebarCtx.remote.mesh.observeBrowserActivity(abort.signal)) {
          if (isAborted() || !event.active) continue
          let targetSessionId: SessionId | undefined
          if (event.sessionId === 'standard') {
            const current = sidebarCtx.get('uiSession')?.adapter.current.getSnapshot().key
            if (typeof current === 'string' && current !== '') {
              targetSessionId = current as SessionId
            }
          } else if (event.sessionId !== '') {
            targetSessionId = event.sessionId as SessionId
          }
          if (targetSessionId === undefined) continue
          const alreadyOpen = sidebarCtx.sidebarRight.tabsIn(targetSessionId)
            .some(tab => tab.kind === AGENT_BROWSER_TAB_KIND)
          if (!alreadyOpen) {
            sidebarCtx.sidebarRight.openTabIn(targetSessionId, AGENT_BROWSER_TAB_KIND)
          }
        }
      }
      void (async () => {
        while (!isAborted()) {
          try {
            await consumeActivity()
          } catch (_activityEnded: unknown) {
            // Reconnect briefly after transient stream errors while mounted.
          }
          if (isAborted()) break
          await sleepOrAbort(1500, abort.signal)
        }
      })()
      return () => { abort.abort() }
    }, 'harness-mesh: agent browser auto-open')
  })

  ctx.inject(['remote:speech', 'slots', 'locale'], (speechCtx) => {
    registerResilientVoiceInput(speechCtx)
  })
}

/**
 * Mount the generated `mesh` Remote contribution, then register the Mesh browser UI.
 * @param ctx - Client root context.
 * @returns Disposer tearing down UI slots before unmounting the Remote.
 */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  const unmountRemote = await ctx.remote.$mount(remote)
  const ui = ctx.inject(['remote:mesh', 'slots', 'locale', 'uiWorkspace'], registerUi)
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
