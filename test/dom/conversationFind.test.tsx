// @vitest-environment jsdom
import { act, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { findSegmentRanges, findTextRanges } from '../../src/shared/conversationFind'
import { ConversationFindBar, ConversationFindToggle } from '../../src/renderer/src/components/ConversationFind'

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/src/i18n', () => ({
  useI18n: () => ({ t: (fr: string, en?: string) => en ?? fr, language: 'en' })
}))

describe('findSegmentRanges / findTextRanges', () => {
  it('matches case- and accent-insensitively across adjacent inline text nodes', () => {
    expect(findTextRanges('Problème d’Erdős arrêté', 'erdos')).toEqual([{ start: 11, end: 16 }])
    expect(findTextRanges('Problème d’Erdős arrêté', 'arrete')).toEqual([{ start: 17, end: 23 }])
    const cross = findSegmentRanges(['Check ', 'Erdős', ' bound'], 'check erdos')
    expect(cross.truncated).toBe(false)
    expect(cross.matches).toEqual([{ startSegment: 0, startOffset: 0, endSegment: 1, endOffset: 5 }])
  })

  it('caps matches cleanly at the requested limit', () => {
    const res = findSegmentRanges(['a a a a a'], 'a', 3)
    expect(res.matches).toHaveLength(3)
    expect(res.truncated).toBe(true)
  })
})

describe('ConversationFindBar', () => {
  let host: HTMLDivElement
  let root: Root
  const highlightMap = new Map<string, { ranges: Range[] }>()

  function installCssHighlights() {
    highlightMap.clear()
    ;(globalThis as any).CSS = { highlights: highlightMap }
    ;(globalThis as any).Highlight = class FakeHighlight {
      ranges: Range[]
      constructor(...ranges: Range[]) {
        this.ranges = ranges
      }
    }
  }

  afterEach(async () => {
    await act(async () => root?.unmount())
    host?.remove()
    delete (globalThis as any).CSS
    delete (globalThis as any).Highlight
  })

  function mount({ hasMore = false, onLoadEarlier = vi.fn(), onPauseFollow = vi.fn() } = {}) {
    installCssHighlights()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)

    function Harness() {
      const scroller = useRef<HTMLDivElement>(null)
      const [open, setOpen] = useState(false)
      const [tick, setTick] = useState(0)
      const [active, setActive] = useState<string | undefined>(undefined)
      return (
        <div>
          <ConversationFindToggle open={open} onToggle={() => { setOpen((o) => !o); setTick((n) => n + 1) }} />
          <ConversationFindBar
            open={open}
            focusTick={tick}
            scroller={scroller}
            contentKey="1"
            hasMore={hasMore}
            loadingEarlier={false}
            onLoadEarlier={onLoadEarlier}
            onPauseFollow={onPauseFollow}
            onActiveMessage={setActive}
            onClose={() => setOpen(false)}
          />
          <div ref={scroller} className="messages">
            <div data-message-id="m1" className={active === 'm1' ? 'search-message-highlight' : undefined}>
              <div className="msg user"><div className="bubble">Pourquoi tu t’es arrêté sur Erdős ?</div></div>
            </div>
            <div data-message-id="m2" className={active === 'm2' ? 'search-message-highlight' : undefined}>
              <div className="msg assistant">
                <div className="markdown"><p>Le cas <strong>Erdős</strong> et encore <code>erdos</code> ici.</p></div>
                <button type="button" className="message-copy">Erdős Copy</button>
              </div>
            </div>
          </div>
        </div>
      )
    }

    act(() => root.render(<Harness />))
    return { onLoadEarlier, onPauseFollow }
  }

  const setInput = async (input: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  it('finds occurrences across messages, skips copy chrome, cycles with Enter/Shift+Enter, and clears on Escape', async () => {
    const { onPauseFollow } = mount()
    const toggle = host.querySelector<HTMLButtonElement>('.conv-find-toggle')!
    await act(async () => toggle.click())

    const input = host.querySelector<HTMLInputElement>('#conversation-find-input')!
    expect(document.activeElement).toBe(input)

    await setInput(input, 'erdos')
    expect(host.querySelector('.conv-find-count')?.textContent).toBe('1 / 3')
    expect(host.querySelector('[data-message-id="m1"]')?.className).toContain('search-message-highlight')
    expect(highlightMap.get('conv-find-active')?.ranges).toHaveLength(1)
    expect(highlightMap.get('conv-find')?.ranges).toHaveLength(2)
    expect(onPauseFollow).toHaveBeenCalled()

    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(host.querySelector('.conv-find-count')?.textContent).toBe('2 / 3')
    expect(host.querySelector('[data-message-id="m2"]')?.className).toContain('search-message-highlight')

    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(host.querySelector('.conv-find-count')?.textContent).toBe('3 / 3')

    // Wraps back to first match
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(host.querySelector('.conv-find-count')?.textContent).toBe('1 / 3')
    expect(host.querySelector('[data-message-id="m1"]')?.className).toContain('search-message-highlight')

    // Shift+Enter wraps backwards to last match
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true })))
    expect(host.querySelector('.conv-find-count')?.textContent).toBe('3 / 3')

    // Escape closes bar and clears CSS highlights
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(host.querySelector('#conversation-find-input')).toBeNull()
    expect(highlightMap.size).toBe(0)
  })

  it('shows zero-match state and exposes the load-earlier button when older history exists', async () => {
    const { onLoadEarlier } = mount({ hasMore: true })
    await act(async () => host.querySelector<HTMLButtonElement>('.conv-find-toggle')!.click())
    const input = host.querySelector<HTMLInputElement>('#conversation-find-input')!

    await setInput(input, 'absent-token')
    expect(host.querySelector('.conv-find-count')?.textContent).toBe('No matches')
    const more = host.querySelector<HTMLButtonElement>('.conv-find-more')!
    expect(more).not.toBeNull()
    await act(async () => more.click())
    expect(onLoadEarlier).toHaveBeenCalledTimes(1)
  })
})
