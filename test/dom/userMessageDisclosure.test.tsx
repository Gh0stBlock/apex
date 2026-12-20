// @vitest-environment jsdom
import { act, useRef, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationFindBar, ConversationFindToggle } from '../../src/renderer/src/components/ConversationFind'
import { ItemView } from '../../src/renderer/src/components/Items'
import { useDomHost } from './helpers'

const mocks = vi.hoisted(() => ({
  open: vi.fn(async (_value: string) => {}),
  toast: vi.fn()
}))

vi.mock('../../src/renderer/src/store', () => ({
  openConversationLink: mocks.open,
  toast: mocks.toast
}))
vi.mock('../../src/renderer/src/i18n', () => ({
  useI18n: () => ({ language: 'en', t: (fr: string, en?: string) => en ?? fr })
}))

const dom = useDomHost()

beforeEach(() => {
  mocks.open.mockReset().mockResolvedValue()
  mocks.toast.mockClear()
})

describe('UserMessageContent disclosure dropdowns', () => {
  it('collapses long inter-conversation messages by default, keeps Open link separate, and expands/collapses on click', async () => {
    const onInspect = vi.fn()
    const sourceUrl = 'apex://conversation/worker-9'
    const innerUrl = 'apex://conversation/audit-3'
    const bodyLines = [
      'SPRINT_DONE',
      '',
      `Audit complete (${innerUrl}) with **literal markdown** preserved.`,
      ...Array.from({ length: 12 }, (_, i) => `Detail line ${i + 1}`)
    ]
    const text = `[Message from Apex conversation: Route UI Audit]\nSource: ${sourceUrl}\n\n${bodyLines.join('\n')}`

    await dom.render(<ItemView item={{ id: 'u1', kind: 'user', text }} onInspect={onInspect} />)

    const bubble = dom.host.querySelector('.bubble')!
    expect(bubble.className).toContain('bubble-structured')
    expect(bubble.className).toContain('bubble-collapsible')

    const trigger = dom.host.querySelector<HTMLButtonElement>('.bubble-disclosure-trigger')!
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(dom.host.querySelector('.bubble-disclosure-title')?.textContent).toBe('Route UI Audit')
    expect(dom.host.querySelector('.bubble-disclosure-meta')?.textContent).toBe('15 lines')
    expect(dom.host.querySelector('.bubble-disclosure-preview')?.textContent).toContain('SPRINT_DONE')

    const bodyEl = dom.host.querySelector<HTMLElement>('.bubble-disclosure-body')!
    expect(bodyEl.hidden).toBe(true)

    // Clicking the Open link navigates to the source conversation without expanding the dropdown
    const openLink = dom.host.querySelector<HTMLAnchorElement>('.bubble-source-link a[data-conversation-id]')!
    expect(trigger.contains(openLink)).toBe(false)
    await act(async () => openLink.click())
    expect(mocks.open).toHaveBeenCalledExactlyOnceWith(sourceUrl)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(onInspect).not.toHaveBeenCalled()

    // Clicking the trigger expands the dropdown and pauses scroll follow
    await act(async () => trigger.click())
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(bodyEl.hidden).toBe(false)
    expect(dom.host.querySelector('.bubble-disclosure-preview')).toBeNull()
    expect(onInspect).toHaveBeenCalledTimes(1)
    // Plain text preserved (no Markdown strong element) and inner conversation link stays clickable
    expect(bodyEl.querySelector('strong')).toBeNull()
    const innerLink = bodyEl.querySelector<HTMLAnchorElement>('a[data-conversation-id]')!
    await act(async () => innerLink.click())
    expect(mocks.open).toHaveBeenLastCalledWith(innerUrl)

    // Bottom Collapse button appears for long expanded bodies (>= 12 lines) and closes it back
    const collapseBtn = dom.host.querySelector<HTMLButtonElement>('.bubble-disclosure-footer button')!
    expect(collapseBtn.textContent).toContain('Collapse')
    await act(async () => collapseBtn.click())
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(bodyEl.hidden).toBe(true)
  })

  it('renders short inter-conversation messages with a compact non-collapsible header', async () => {
    const text = '[Message from Apex conversation: Quick ping]\nSource: apex://conversation/ping-1\n\nReady to merge.'
    await dom.render(<ItemView item={{ id: 'u-short', kind: 'user', text }} />)

    expect(dom.host.querySelector('.bubble-disclosure-trigger')).toBeNull()
    expect(dom.host.querySelector('.bubble-disclosure-static')?.textContent).toContain('Quick ping')
    const bodyEl = dom.host.querySelector<HTMLElement>('.bubble-disclosure-body')!
    expect(bodyEl.hidden).toBe(false)
    expect(bodyEl.textContent).toBe('Ready to merge.')
  })

  it('collapses long plain user prompts and supports single-paragraph char count labels', async () => {
    const longMultiline = Array.from({ length: 14 }, (_, i) => `Requirement ${i + 1}`).join('\n')
    await dom.render(<ItemView item={{ id: 'u-long', kind: 'user', text: longMultiline }} />)

    const toggle = dom.host.querySelector<HTMLButtonElement>('.bubble-long-toggle')!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.textContent).toContain('Show all · 14 lines')
    expect(dom.host.querySelector('.bubble-long')?.className).not.toContain('open')

    await act(async () => toggle.click())
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.textContent).toContain('Collapse')
    expect(dom.host.querySelector('.bubble-long')?.className).toContain('open')

    const singleParagraph = 'alpha '.repeat(130).trim()
    await dom.render(<ItemView item={{ id: 'u-para', kind: 'user', text: singleParagraph }} />)
    expect(dom.host.querySelector('.bubble-long-toggle')?.textContent).toContain(`${singleParagraph.length} chars`)
  })

  it('collapses structured incoming-message notices while leaving short notices intact', async () => {
    const longNotice = `[Message from Apex conversation: Inbox Sender]\nSource: apex://conversation/in-1\n\n${Array.from({ length: 6 }, (_, i) => `Row ${i + 1}`).join('\n')}`
    await dom.render(
      <ItemView item={{ id: 'n1', kind: 'notice', tone: 'info', fromConversation: 'in-1', text: longNotice }} />
    )
    expect(dom.host.querySelector('.incoming-message.incoming-structured')).not.toBeNull()
    expect(dom.host.querySelector('.bubble-disclosure-trigger')?.getAttribute('aria-expanded')).toBe('false')

    await dom.render(
      <ItemView item={{ id: 'n2', kind: 'notice', tone: 'info', fromConversation: 'in-1', text: 'Direct message' }} />
    )
    expect(dom.host.querySelector('.incoming-message.incoming-structured')).toBeNull()
    expect(dom.host.querySelector('.incoming-message')?.textContent).toBe('Direct message')
  })

  it('lets ConversationFind match inside collapsed messages without double-counting preview or chrome, and auto-expands', async () => {
    const text = [
      '[Message from Apex conversation: Worker Report]',
      'Source: apex://conversation/w-find',
      '',
      'UNIQUE_NEEDLE_TAG',
      'Second summary line.',
      'Third line.',
      'Fourth line with DEEP_HIDDEN_TOKEN inside.'
    ].join('\n')

    function Harness() {
      const scroller = useRef<HTMLDivElement>(null)
      const [open, setOpen] = useState(false)
      const [tick, setTick] = useState(0)
      const [active, setActive] = useState<string | undefined>(undefined)
      return (
        <div>
          <ConversationFindToggle open={open} onToggle={() => { setOpen(o => !o); setTick(n => n + 1) }} />
          <ConversationFindBar
            open={open}
            focusTick={tick}
            scroller={scroller}
            contentKey="1"
            hasMore={false}
            loadingEarlier={false}
            onLoadEarlier={() => {}}
            onPauseFollow={() => {}}
            onActiveMessage={setActive}
            onClose={() => setOpen(false)}
          />
          <div ref={scroller} className="messages">
            <div data-message-id="m-collapsed" className={active === 'm-collapsed' ? 'search-message-highlight' : undefined}>
              <ItemView item={{ id: 'm-collapsed', kind: 'user', text }} searchHighlight={active === 'm-collapsed'} />
            </div>
          </div>
        </div>
      )
    }

    await dom.render(<Harness />)

    const setInput = async (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      await act(async () => {
        setter.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }

    await act(async () => dom.host.querySelector<HTMLButtonElement>('.conv-find-toggle')!.click())
    const input = dom.host.querySelector<HTMLInputElement>('#conversation-find-input')!

    // Chrome words ("lines", "Open") must not produce false matches
    await setInput(input, 'lines')
    expect(dom.host.querySelector('.conv-find-count')?.textContent).toBe('No matches')
    expect(dom.host.querySelector('.bubble-disclosure-trigger')?.getAttribute('aria-expanded')).toBe('false')

    // Word appearing in both preview and body counts exactly once and auto-expands the dropdown
    await setInput(input, 'UNIQUE_NEEDLE_TAG')
    expect(dom.host.querySelector('.conv-find-count')?.textContent).toBe('1 / 1')
    expect(dom.host.querySelector('.bubble-disclosure-trigger')?.getAttribute('aria-expanded')).toBe('true')
    expect(dom.host.querySelector<HTMLElement>('.bubble-disclosure-body')?.hidden).toBe(false)

    // Token deeper in the body also matches
    await setInput(input, 'DEEP_HIDDEN_TOKEN')
    expect(dom.host.querySelector('.conv-find-count')?.textContent).toBe('1 / 1')
  })
})
