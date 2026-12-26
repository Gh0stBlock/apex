// Marks the window as inactive while Apex is in the background (another app has focus, the window
// is hidden, or the user has not interacted with it for a minute). CSS then pauses endless
// indicators (agent orbit, spinner, streaming caret) so Chromium stops redrawing static frames.
// While active, endless stepped animations share one clock (startTime = 0) so multiple activity
// icons tick together (~12-14 fps instead of 60 fps across staggered mount times).

export const WINDOW_IDLE_PAUSE_MS = 60_000
const ACTIVITY_THROTTLE_MS = 1_000
const SYNCED_ANIMATIONS = new Set([
  'agent-orbit',
  'agent-presence',
  'spin',
  'recovery-spin',
  'apex-chat-spin',
  'sidebar-ai-pulse'
])

/** Aligns endless CSS indicator animations in `root` to a single epoch so they tick on the same frames. */
export function syncIndicatorAnimations(root: Pick<Element, 'getAnimations'> | Document = document): void {
  if (typeof root.getAnimations !== 'function') return
  for (const anim of root.getAnimations({ subtree: true })) {
    const name = (anim as CSSAnimation).animationName
    if (name && SYNCED_ANIMATIONS.has(name) && anim.startTime !== 0) {
      try { anim.startTime = 0 } catch { /* timeline inactive */ }
    }
  }
}

export function trackWindowActivity(
  root: HTMLElement = document.documentElement,
  idleMs = WINDOW_IDLE_PAUSE_MS
): () => void {
  let idle = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let lastInputAt = 0
  let inactive = false

  const clearIdle = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }

  const sync = (): void => {
    const away = document.hidden || !document.hasFocus()
    if (away) {
      clearIdle()
      idle = false
    } else if (!idle && idleTimer === undefined && idleMs > 0) {
      idleTimer = setTimeout(() => {
        idleTimer = undefined
        idle = true
        sync()
      }, idleMs)
    }
    const nextInactive = away || idle
    root.classList.toggle('window-inactive', nextInactive)
    if (inactive && !nextInactive) syncIndicatorAnimations(root)
    inactive = nextInactive
  }

  const onInput = (): void => {
    if (document.hidden || !document.hasFocus()) return
    const now = Date.now()
    if (!idle && now - lastInputAt < ACTIVITY_THROTTLE_MS) return
    lastInputAt = now
    clearIdle()
    if (idle) {
      idle = false
      sync()
    } else if (idleMs > 0) {
      idleTimer = setTimeout(() => {
        idleTimer = undefined
        idle = true
        sync()
      }, idleMs)
    }
  }

  const onAnimationStart = (event: AnimationEvent): void => {
    if (!SYNCED_ANIMATIONS.has(event.animationName)) return
    const target = event.target as Element | null
    if (target && typeof target.getAnimations === 'function') syncIndicatorAnimations(target)
  }

  window.addEventListener('focus', sync)
  window.addEventListener('blur', sync)
  document.addEventListener('visibilitychange', sync)
  window.addEventListener('pointerdown', onInput, { passive: true })
  window.addEventListener('pointermove', onInput, { passive: true })
  window.addEventListener('keydown', onInput, { passive: true })
  window.addEventListener('wheel', onInput, { passive: true })
  root.addEventListener('animationstart', onAnimationStart as EventListener)
  sync()
  if (!inactive) syncIndicatorAnimations(root)

  return () => {
    clearIdle()
    window.removeEventListener('focus', sync)
    window.removeEventListener('blur', sync)
    document.removeEventListener('visibilitychange', sync)
    window.removeEventListener('pointerdown', onInput)
    window.removeEventListener('pointermove', onInput)
    window.removeEventListener('keydown', onInput)
    window.removeEventListener('wheel', onInput)
    root.removeEventListener('animationstart', onAnimationStart as EventListener)
    root.classList.remove('window-inactive')
  }
}
