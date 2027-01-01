/**
 * Right-Sidebar live interactive Agent Browser tab (`agent-browser`).
 *
 * Streams headless Chrome screencast frames over the `mesh` Typert Remote and
 * forwards mouse, wheel, keyboard, IME text, and navigation actions directly
 * to the session's managed Chrome instance without opening external windows.
 *
 * @module @deepseek-ai/dsh-harness-mesh/client/AgentBrowserTab
 */

import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type SyntheticEvent,
  type WheelEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import {
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconGlobeOutlineRegular,
  IconRefreshOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  MeshBrowserActionRequest,
  MeshBrowserFrameEvent,
  MeshBrowserMouseButton,
} from '../types.ts'
import css from './AgentBrowserTab.module.css'

/** Stable tab kind registered with `ctx.sidebarRightTabs`. */
export const AGENT_BROWSER_TAB_KIND = 'agent-browser'

/** Stable keyed slot id for the right-Sidebar Agent Browser tab. */
export const AGENT_BROWSER_TAB_ID = '@deepseek-ai/dsh-harness-mesh/agent-browser'

/** Registration-side business face injected into {@link AgentBrowserBody}. */
export interface AgentBrowserInjected {
  readonly sessionId: SessionId
  readonly subscribe: (onFrame: (frame: MeshBrowserFrameEvent) => void) => () => void
  readonly sendAction: (action: MeshBrowserActionRequest) => Promise<MeshBrowserFrameEvent>
}

export type AgentBrowserBodyProps =
  PropsRuntime<'sidebar.right.pane.tab'>
  & PropsLocale<'harnessMesh'>
  & InjectFace<AgentBrowserInjected>

export type AgentBrowserTitleProps =
  PropsRuntime<'sidebar.right.pane.tab.title'>
  & PropsLocale<'harnessMesh'>

function mouseButtonOf(button: number): MeshBrowserMouseButton {
  if (button === 2) return 'right'
  if (button === 1) return 'middle'
  return 'left'
}

/** Render the right-Sidebar chip title for the Agent Browser tab. */
export function AgentBrowserTitle({ t }: AgentBrowserTitleProps): ReactNode {
  return (
    <>
      <IconGlobeOutlineRegular className={css.titleIcon} />
      {t('browser.tabTitle')}
    </>
  )
}

/** Render the live interactive headless Chrome viewport inside the right Sidebar. */
export function AgentBrowserBody({
  subscribe,
  sendAction,
  t,
}: AgentBrowserBodyProps): ReactNode {
  const [frame, setFrame] = useState<MeshBrowserFrameEvent | null>(null)
  const [addressDraft, setAddressDraft] = useState('')
  const [addressFocused, setAddressFocused] = useState(false)
  const [textDraft, setTextDraft] = useState('')
  const [actionError, setActionError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const lastWheelAt = useRef(0)

  useEffect(() => subscribe((next) => {
    setFrame(next)
    if (next.status !== 'error') {
      setActionError(null)
    }
  }), [subscribe])

  const displayedAddress = addressFocused ? addressDraft : (frame?.url ?? addressDraft)

  const runAction = useCallback(async (action: MeshBrowserActionRequest, markBusy = false): Promise<void> => {
    if (markBusy) setBusy(true)
    setActionError(null)
    try {
      const updated = await sendAction(action)
      setFrame(updated)
    } catch (error: unknown) {
      setActionError(error instanceof Error ? error.message : String(error))
    } finally {
      if (markBusy) setBusy(false)
    }
  }, [sendAction])

  const resolveCoords = useCallback((clientX: number, clientY: number): { x: number; y: number } | undefined => {
    const img = imgRef.current
    if (img === null || frame === null) return undefined
    const rect = img.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return undefined
    const viewportW = frame.width ?? 1280
    const viewportH = frame.height ?? 800
    const relX = (clientX - rect.left) / rect.width
    const relY = (clientY - rect.top) / rect.height
    if (relX < 0 || relX > 1 || relY < 0 || relY > 1) return undefined
    return {
      x: Math.round(relX * viewportW),
      y: Math.round(relY * viewportH),
    }
  }, [frame])

  const handleNavigate = (event: SyntheticEvent): void => {
    event.preventDefault()
    const target = addressDraft.trim()
    if (target === '') return
    setAddressFocused(false)
    void runAction({ kind: 'navigate', url: target }, true)
  }

  const handleSendText = (event: SyntheticEvent): void => {
    event.preventDefault()
    if (textDraft === '') return
    const payload = textDraft
    setTextDraft('')
    void runAction({ kind: 'text', text: payload })
  }

  const handleMouseDown = (event: MouseEvent<HTMLImageElement>): void => {
    stageRef.current?.focus()
    const coords = resolveCoords(event.clientX, event.clientY)
    if (coords === undefined) return
    void runAction({
      kind: 'mouse',
      type: 'mousePressed',
      x: coords.x,
      y: coords.y,
      button: mouseButtonOf(event.button),
      clickCount: event.detail > 0 ? event.detail : 1,
    })
  }

  const handleMouseUp = (event: MouseEvent<HTMLImageElement>): void => {
    const coords = resolveCoords(event.clientX, event.clientY)
    if (coords === undefined) return
    void runAction({
      kind: 'mouse',
      type: 'mouseReleased',
      x: coords.x,
      y: coords.y,
      button: mouseButtonOf(event.button),
      clickCount: event.detail > 0 ? event.detail : 1,
    })
  }

  const handleWheel = (event: WheelEvent<HTMLImageElement>): void => {
    const now = Date.now()
    if (now - lastWheelAt.current < 40) return
    lastWheelAt.current = now
    const coords = resolveCoords(event.clientX, event.clientY)
    if (coords === undefined) return
    void runAction({
      kind: 'mouse',
      type: 'mouseWheel',
      x: coords.x,
      y: coords.y,
      deltaX: Math.round(event.deltaX),
      deltaY: Math.round(event.deltaY),
    })
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (frame?.status !== 'ready') return
    if (event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key === 'Shift' || event.key === 'CapsLock' || event.key === 'Process') return
    event.preventDefault()
    void runAction({
      kind: 'key',
      key: event.key,
      code: event.code,
      ...(event.key.length === 1 ? { text: event.key } : {}),
    })
  }

  const status = frame?.status ?? 'idle'
  const isReady = status === 'ready'
  const isStarting = status === 'starting' || busy
  const visibleError = actionError ?? (status === 'error' ? (frame?.error ?? null) : null)

  let statusLabel: string
  let statusClassName = css.statusBadge ?? ''
  if (status === 'ready') {
    statusLabel = t('browser.status.ready')
    statusClassName = `${css.statusBadge ?? ''} ${css.statusReady ?? ''}`
  } else if (status === 'starting') {
    statusLabel = t('browser.status.starting')
  } else if (status === 'error') {
    statusLabel = t('browser.status.error')
    statusClassName = `${css.statusBadge ?? ''} ${css.statusError ?? ''}`
  } else {
    statusLabel = t('browser.status.idle')
  }

  let stageBody: ReactNode
  if (frame?.frameBase64 !== undefined && frame.frameBase64 !== '') {
    stageBody = (
      <img
        ref={imgRef}
        className={css.frameImg}
        src={`data:image/jpeg;base64,${frame.frameBase64}`}
        alt={t('browser.viewportAlt')}
        draggable={false}
        onMouseDown={handleMouseDown}
        onMouseUp={handleMouseUp}
        onWheel={handleWheel}
        onContextMenu={(event) => { event.preventDefault() }}
      />
    )
  } else if (isStarting) {
    stageBody = (
      <div className={css.emptyState}>
        <p className={css.emptyDesc}>{t('browser.startingDesc')}</p>
      </div>
    )
  } else {
    stageBody = (
      <div className={css.emptyState}>
        <h3 className={css.emptyTitle}>{t('browser.idleTitle')}</h3>
        <p className={css.emptyDesc}>{t('browser.idleDesc')}</p>
        <button
          type="button"
          className={css.actionBtn}
          disabled={isStarting}
          onClick={() => { void runAction({ kind: 'launch' }, true) }}
        >
          {status === 'error' ? t('browser.retry') : t('browser.launch')}
        </button>
      </div>
    )
  }

  return (
    <div className={css.root} data-mesh-agent-browser="">
      <div className={css.toolbar}>
        <button
          type="button"
          className={css.iconBtn}
          title={t('browser.back')}
          aria-label={t('browser.back')}
          disabled={!isReady}
          onClick={() => { void runAction({ kind: 'back' }) }}
        >
          <IconChevronLeftOutlineRegular size={14} />
        </button>
        <button
          type="button"
          className={css.iconBtn}
          title={t('browser.forward')}
          aria-label={t('browser.forward')}
          disabled={!isReady}
          onClick={() => { void runAction({ kind: 'forward' }) }}
        >
          <IconChevronRightOutlineRegular size={14} />
        </button>
        <button
          type="button"
          className={css.iconBtn}
          title={t('browser.reload')}
          aria-label={t('browser.reload')}
          disabled={!isReady}
          onClick={() => { void runAction({ kind: 'reload' }) }}
        >
          <IconRefreshOutlineRegular size={14} />
        </button>

        <form className={css.addressForm} onSubmit={handleNavigate}>
          <input
            type="text"
            className={css.addressInput}
            value={displayedAddress}
            placeholder={t('browser.addressPlaceholder')}
            aria-label={t('browser.addressAria')}
            onFocus={() => {
              setAddressDraft(frame?.url ?? '')
              setAddressFocused(true)
            }}
            onBlur={() => { setAddressFocused(false) }}
            onChange={(event) => { setAddressDraft(event.target.value) }}
          />
        </form>

        <span className={statusClassName}>
          {statusLabel}
        </span>

        {isReady ? (
          <button
            type="button"
            className={css.iconBtn}
            title={t('browser.stop')}
            aria-label={t('browser.stop')}
            onClick={() => { void runAction({ kind: 'stop' }, true) }}
          >
            <IconCloseOutlineRegular size={14} />
          </button>
        ) : null}
      </div>

      {visibleError !== null ? <div className={css.errorBanner}>{visibleError}</div> : null}

      <div
        ref={stageRef}
        className={css.stage}
        tabIndex={0}
        role="application"
        aria-label={t('browser.viewportAria')}
        onKeyDown={handleKeyDown}
      >
        {stageBody}
      </div>

      {isReady ? (
        <form className={css.textBar} onSubmit={handleSendText}>
          <input
            type="text"
            className={css.textBarInput}
            value={textDraft}
            placeholder={t('browser.textInputPlaceholder')}
            onChange={(event) => { setTextDraft(event.target.value) }}
          />
          <button type="submit" className={css.textBarSend} disabled={textDraft === ''}>
            {t('browser.textSend')}
          </button>
        </form>
      ) : null}
    </div>
  )
}
