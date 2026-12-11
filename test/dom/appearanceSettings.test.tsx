// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { revealRadius, switchAppearance } from '../../src/renderer/src/appearance'

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({
  state: { prefs: {} as { appearance?: 'system' | 'light' | 'dark' } },
  setAppearance: vi.fn(async (_value: string) => false),
  toast: vi.fn()
}))
vi.mock('../../src/renderer/src/store', () => ({
  api: { setAppearance: mocks.setAppearance },
  toast: mocks.toast,
  useApp: (select: (s: typeof mocks.state) => unknown) => select(mocks.state)
}))
vi.mock('../../src/renderer/src/i18n', () => ({
  useI18n: () => ({ t: (fr: string, en?: string) => en ?? fr, language: 'en' })
}))

/** A controllable prefers-color-scheme / reduced-motion pair. */
function fakeWindow(dark: boolean, reduced = false) {
  const listeners = new Set<() => void>()
  const scheme = {
    matches: dark,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn)
  }
  const win = {
    innerWidth: 1000, innerHeight: 600,
    matchMedia: (q: string) => (q.includes('reduced-motion') ? { matches: reduced } : scheme),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: number) => clearTimeout(id)
  }
  const flip = () => { scheme.matches = !scheme.matches; for (const fn of [...listeners]) fn() }
  return { win: win as unknown as Window, scheme, listeners, flip }
}

describe('revealRadius', () => {
  it('reaches the farthest corner of the window', () => {
    expect(revealRadius(0, 0, 300, 400)).toBe(500)
    expect(revealRadius(300, 400, 300, 400)).toBe(500)
    expect(revealRadius(150, 200, 300, 400)).toBe(250)
  })
})

describe('switchAppearance', () => {
  it('without view transitions: applies, and waits for the color scheme to flip when it changes', async () => {
    const f = fakeWindow(true)
    const doc = { documentElement: document.documentElement } as unknown as Document
    let done = false
    const p = switchAppearance('light', { x: 1, y: 1 }, { set: async () => false, win: f.win, doc }).then(() => { done = true })
    await Promise.resolve(); await Promise.resolve()
    expect(done).toBe(false)
    f.flip()
    await p
    expect(done).toBe(true)
    expect(f.listeners.size).toBe(0)
  })

  it('resolves at once when the effective scheme does not change, and reports a failure', async () => {
    const f = fakeWindow(true)
    const doc = { documentElement: document.documentElement } as unknown as Document
    await switchAppearance('system', { x: 1, y: 1 }, { set: async () => true, win: f.win, doc })
    await expect(switchAppearance('light', null, { set: async () => { throw new Error('refused') }, win: f.win, doc })).rejects.toThrow('refused')
    expect(f.listeners.size).toBe(0)
  })

  it('reveals the new theme in a circle from the origin, then clears its marker class', async () => {
    const f = fakeWindow(false)
    const root = document.createElement('html')
    root.animate = vi.fn() as never
    let finish: () => void = () => undefined
    const doc = {
      documentElement: root,
      startViewTransition(cb: () => Promise<void>) {
        const updateCallbackDone = cb()
        return { updateCallbackDone, ready: updateCallbackDone, finished: new Promise<void>((r) => { finish = r }) }
      }
    } as unknown as Document
    const p = switchAppearance('dark', { x: 100, y: 50 }, { set: async () => { f.flip(); return true }, win: f.win, doc })
    expect(root.classList.contains('theme-reveal')).toBe(true)
    await p
    await Promise.resolve()
    expect(root.animate).toHaveBeenCalledWith(
      { clipPath: ['circle(0px at 100px 50px)', `circle(${revealRadius(100, 50, 1000, 600)}px at 100px 50px)`] },
      expect.objectContaining({ pseudoElement: '::view-transition-new(root)' })
    )
    finish()
    await new Promise((r) => setTimeout(r, 0))
    expect(root.classList.contains('theme-reveal')).toBe(false)
  })

  it('skips the animation when reduced motion is requested', async () => {
    const f = fakeWindow(false, true)
    const start = vi.fn()
    const doc = { documentElement: document.documentElement, startViewTransition: start } as unknown as Document
    await switchAppearance('dark', { x: 1, y: 1 }, { set: async () => false, win: f.win, doc })
    expect(start).not.toHaveBeenCalled()
  })
})

describe('AppearanceSettings', () => {
  let host: HTMLDivElement
  let root: Root
  beforeEach(() => {
    mocks.state.prefs = {}
    mocks.setAppearance.mockClear()
    window.matchMedia = ((q: string) => ({ matches: false, addEventListener() {}, removeEventListener() {}, media: q })) as never
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(() => { act(() => root.unmount()); host.remove() })

  const render = async () => {
    const { AppearanceSettings } = await import('../../src/renderer/src/components/AppearanceSettings')
    act(() => root.render(<AppearanceSettings />))
  }
  const radios = () => [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')]

  it('never set: shows the three themes with "Match macOS" selected', async () => {
    await render()
    expect(radios().map((r) => r.textContent)).toEqual(['Match macOS', 'Light', 'Dark'])
    expect(radios().map((r) => r.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false'])
  })

  it('applies a new theme once, and ignores the one already selected', async () => {
    mocks.state.prefs = { appearance: 'dark' }
    await render()
    await act(async () => { radios()[2].click() })
    expect(mocks.setAppearance).not.toHaveBeenCalled()
    await act(async () => { radios()[1].click() })
    expect(mocks.setAppearance).toHaveBeenCalledTimes(1)
    expect(mocks.setAppearance).toHaveBeenCalledWith('light')
  })
})
