// Switching between light and dark: the new theme spreads in a circle from the option that was clicked.
// The colors themselves follow prefers-color-scheme, which the main process drives through
// nativeTheme.themeSource, so the transition waits for that media query to flip before revealing.

import type { Appearance } from '../../shared/types'

/** Radius of a circle centred on (x, y) that covers the whole window. */
export function revealRadius(x: number, y: number, width: number, height: number): number {
  return Math.hypot(Math.max(x, width - x), Math.max(y, height - y))
}

export interface AppearanceDeps {
  /** Applies the appearance and resolves with the effective dark state. */
  set(value: Appearance): Promise<boolean>
  win?: Window
  doc?: Document
}

/** How long to wait for prefers-color-scheme to flip before revealing anyway. */
const FLIP_TIMEOUT_MS = 800
const REVEAL_MS = 560

type ViewTransition = { ready: Promise<void>; finished: Promise<void>; updateCallbackDone: Promise<void> }

export async function switchAppearance(value: Appearance, origin: { x: number; y: number } | null, deps: AppearanceDeps): Promise<void> {
  const win = deps.win ?? window
  const doc = deps.doc ?? document
  const scheme = win.matchMedia('(prefers-color-scheme: dark)')

  const apply = async (): Promise<void> => {
    const before = scheme.matches
    let settle: () => void = () => undefined
    const flipped = new Promise<void>((resolve) => { settle = resolve })
    const onChange = (): void => settle()
    scheme.addEventListener('change', onChange)
    const timer = win.setTimeout(() => settle(), FLIP_TIMEOUT_MS)
    try {
      const dark = await deps.set(value)
      if (dark !== before && scheme.matches === before) await flipped
    } finally {
      win.clearTimeout(timer)
      scheme.removeEventListener('change', onChange)
    }
  }

  const start = (doc as Document & { startViewTransition?: (cb: () => Promise<void>) => ViewTransition }).startViewTransition
  const reduced = win.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (!start || reduced || !origin) return apply()

  const root = doc.documentElement
  root.classList.add('theme-reveal')
  const transition = start.call(doc, apply)
  transition.ready.then(() => {
    const r = revealRadius(origin.x, origin.y, win.innerWidth, win.innerHeight)
    root.animate(
      { clipPath: [`circle(0px at ${origin.x}px ${origin.y}px)`, `circle(${r}px at ${origin.x}px ${origin.y}px)`] },
      { duration: REVEAL_MS, easing: 'cubic-bezier(0.23, 1, 0.32, 1)', pseudoElement: '::view-transition-new(root)' }
    )
  }).catch(() => undefined)
  transition.finished.finally(() => root.classList.remove('theme-reveal')).catch(() => undefined)
  // Rejects when the appearance could not be applied (the caller reports it).
  await transition.updateCallbackDone
}
