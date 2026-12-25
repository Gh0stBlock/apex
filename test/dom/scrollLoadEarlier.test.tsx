/// <reference types="node" />
// @vitest-environment jsdom
import { act, Fragment, useState, type ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import { useConversationScroll } from '../../src/renderer/src/components/useConversationScroll'
import { nextFrame, useDomHost } from './helpers'

const dom = useDomHost()

function setScrollMetrics(el: HTMLElement, metrics: { scrollHeight: number; clientHeight: number; scrollTop?: number }) {
  Object.defineProperty(el, 'scrollHeight', { value: metrics.scrollHeight, configurable: true })
  Object.defineProperty(el, 'clientHeight', { value: metrics.clientHeight, configurable: true })
  if (metrics.scrollTop !== undefined) el.scrollTop = metrics.scrollTop
}

const dispatchScroll = (el: HTMLElement, scrollTop?: number) => act(async () => {
  if (scrollTop !== undefined) el.scrollTop = scrollTop
  el.dispatchEvent(new Event('scroll'))
})

const dispatchWheel = (el: HTMLElement, init: WheelEventInit, waitFrame = false) => act(async () => {
  el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, ...init }))
  if (waitFrame) await nextFrame()
})

interface HarnessRef {
  scroller: HTMLDivElement
  scroll: ReturnType<typeof useConversationScroll>
}

function ScrollHarness({ sessionId, deps, hasMore, loading, auto, load, onRef, children, extra, ready = true, complete }: {
  sessionId: string
  deps: unknown[]
  hasMore: boolean
  loading: boolean
  auto: boolean
  load: () => Promise<void>
  onRef: (ref: HarnessRef) => void
  children: ReactNode
  extra?: (scroll: ReturnType<typeof useConversationScroll>) => ReactNode
  ready?: boolean
  complete?: boolean
}) {
  const scroll = useConversationScroll(sessionId, ready, deps, { hasMore, loading, auto, load }, complete)
  return (
    <>
      <div
        className="messages"
        ref={(el) => {
          (scroll.scroller as { current: HTMLDivElement | null }).current = el
          if (el) onRef({ scroller: el, scroll })
        }}
        onScroll={scroll.onScroll}
        onWheel={scroll.onWheel}
      >
        {children}
      </div>
      {extra?.(scroll)}
    </>
  )
}

it('auto-loads earlier messages when scrolling up near the top and preserves scroll position without cascading', async () => {
  const load = vi.fn<() => Promise<void>>()
  let resolveLoad!: () => void
  let setItems!: (items: string[]) => void
  let setLoading!: (v: boolean) => void
  let ref!: HarnessRef

  function Harness() {
    const [items, updateItems] = useState(['m3', 'm4'])
    const [loading, updateLoading] = useState(false)
    setItems = updateItems
    setLoading = updateLoading
    return (
      <ScrollHarness sessionId="auto-scroll-1" deps={[items]} hasMore={items.length < 4} loading={loading} auto load={load} onRef={r => { ref = r }}>
        {items.map(id => <div key={id} data-turn-id={`turn-${id}`}><div data-message-id={id}>{id}</div></div>)}
      </ScrollHarness>
    )
  }

  await dom.render(<Harness />)
  setScrollMetrics(ref.scroller, { scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 })
  await dispatchScroll(ref.scroller)

  // Opening at the bottom or staying far from top must never trigger auto-load.
  expect(load).not.toHaveBeenCalled()

  // Scroll upward into mid-conversation (still > 200px from top) -> still no load.
  await dispatchScroll(ref.scroller, 500)
  expect(load).not.toHaveBeenCalled()

  // Scroll upward within 200px of top -> triggers one loadEarlier call.
  load.mockImplementationOnce(() => {
    setLoading(true)
    return new Promise<void>((resolve) => { resolveLoad = resolve })
  })
  await dispatchScroll(ref.scroller, 150)
  expect(load).toHaveBeenCalledTimes(1)

  // Continued upward scrolling while load is in flight must not trigger a second load.
  await dispatchScroll(ref.scroller, 40)
  expect(load).toHaveBeenCalledTimes(1)

  // Prepend older items (+1200px) and resolve load -> scrollTop shifts by +1200px (40 -> 1240), never jumping to 0.
  await act(async () => {
    setScrollMetrics(ref.scroller, { scrollHeight: 3200, clientHeight: 600 })
    setItems(['m1', 'm2', 'm3', 'm4'])
    setLoading(false)
    resolveLoad()
    await nextFrame()
  })
  expect(ref.scroller.scrollTop).toBe(1240)
  expect(load).toHaveBeenCalledTimes(1)
})

it('anchors on data-message-id even when prepended history renames the leading before-* turn id', async () => {
  let resolveLoad!: () => void
  let setTurnId!: (id: string) => void
  let setPrependOffset!: (px: number) => void
  let ref!: HarnessRef
  let msgEl!: HTMLDivElement
  let prependOffset = 0
  const load = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve }))

  function Harness() {
    const [turnId, updateTurnId] = useState('before-m1')
    const [, bump] = useState(0)
    setTurnId = updateTurnId
    setPrependOffset = (px: number) => { prependOffset = px; bump(n => n + 1) }
    return (
      <ScrollHarness sessionId="anchor-rename-1" deps={[turnId, prependOffset]} hasMore loading={false} auto load={load} onRef={r => { ref = r }}>
        <div data-turn-id={turnId}><div data-message-id="m1" ref={(el) => { if (el) msgEl = el }}>Answer</div></div>
      </ScrollHarness>
    )
  }

  await dom.render(<Harness />)
  setScrollMetrics(ref.scroller, { scrollHeight: 1500, clientHeight: 600, scrollTop: 500 })
  ref.scroller.getBoundingClientRect = () => ({ top: 100, bottom: 700, left: 0, right: 800, width: 800, height: 600, x: 0, y: 100, toJSON: () => ({}) })
  // Message m1 currently sits 120px below the scroller top (y = 220), and moves down by prependOffset - (scrollTop - 100).
  msgEl.getBoundingClientRect = () => {
    const top = 100 + 120 + prependOffset - (ref.scroller.scrollTop - 100)
    return { top, bottom: top + 80, left: 0, right: 800, width: 800, height: 80, x: 0, y: top, toJSON: () => ({}) }
  }

  await dispatchScroll(ref.scroller)
  await dispatchScroll(ref.scroller, 100)
  expect(load).toHaveBeenCalledTimes(1)

  // Older history prepends 900px and merges m1 under its original user turn id ("user-0").
  await act(async () => {
    setScrollMetrics(ref.scroller, { scrollHeight: 2400, clientHeight: 600 })
    setTurnId('user-0')
    setPrependOffset(900)
    resolveLoad()
    await nextFrame()
  })
  expect(ref.scroller.scrollTop).toBe(1000)
})

it('loads earlier on upward wheel at scrollTop=0 for short pages, ignores downward/nested wheel, and respects auto=false after errors', async () => {
  const load = vi.fn(async () => {})
  let setAuto!: (v: boolean) => void
  let ref!: HarnessRef
  let innerScrollEl!: HTMLDivElement
  let manualBtn!: HTMLButtonElement

  function Harness() {
    const [auto, updateAuto] = useState(true)
    setAuto = updateAuto
    return (
      <ScrollHarness sessionId="wheel-short-1" deps={[auto]} hasMore loading={false} auto={auto} load={load} onRef={r => { ref = r }}
        extra={s => <button type="button" ref={(el) => { if (el) manualBtn = el }} onClick={s.loadEarlier}>Load earlier</button>}>
        <div ref={(el) => { if (el) innerScrollEl = el }}>Inner code block</div>
      </ScrollHarness>
    )
  }

  await dom.render(<Harness />)
  setScrollMetrics(ref.scroller, { scrollHeight: 300, clientHeight: 600, scrollTop: 0 })
  setScrollMetrics(innerScrollEl, { scrollHeight: 400, clientHeight: 100, scrollTop: 50 })

  // Downward wheel and horizontal wheel never load earlier history.
  await act(async () => {
    ref.scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true }))
    ref.scroller.dispatchEvent(new WheelEvent('wheel', { deltaX: -80, deltaY: -10, bubbles: true }))
  })
  expect(load).not.toHaveBeenCalled()

  // Upward wheel inside a nested scrollable container that still has scrollTop > 0 must not trigger.
  await dispatchWheel(innerScrollEl, { deltaY: -40 })
  expect(load).not.toHaveBeenCalled()

  // Upward wheel at scrollTop=0 on a short conversation triggers auto-load.
  await dispatchWheel(ref.scroller, { deltaY: -40 }, true)
  expect(load).toHaveBeenCalledTimes(1)

  // When auto is disabled (e.g. after a loadError), wheel does not retry automatically, while manual button still works.
  await act(async () => setAuto(false))
  await dispatchWheel(ref.scroller, { deltaY: -40 }, true)
  expect(load).toHaveBeenCalledTimes(1)

  await act(async () => { manualBtn.click(); await nextFrame() })
  expect(load).toHaveBeenCalledTimes(2)
})

it('cancels scroll anchor restoration if the user jumps to latest while earlier history is loading', async () => {
  let resolveLoad!: () => void
  let setItems!: (items: string[]) => void
  let ref!: HarnessRef
  let latestBtn!: HTMLButtonElement
  const load = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve }))

  function Harness() {
    const [items, updateItems] = useState(['m3', 'm4'])
    setItems = updateItems
    return (
      <ScrollHarness sessionId="jump-latest-cancel-1" deps={[items]} hasMore={items.length < 4} loading={false} auto load={load} onRef={r => { ref = r }}
        extra={s => <button type="button" ref={(el) => { if (el) latestBtn = el }} onClick={s.latest}>Latest</button>}>
        {items.map(id => <div key={id} data-turn-id={`turn-${id}`}><div data-message-id={id}>{id}</div></div>)}
      </ScrollHarness>
    )
  }

  await dom.render(<Harness />)
  setScrollMetrics(ref.scroller, { scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 })
  await dispatchScroll(ref.scroller)
  await dispatchScroll(ref.scroller, 100)
  expect(load).toHaveBeenCalledTimes(1)

  // User clicks "Latest messages" before the earlier page finishes loading.
  await act(async () => { latestBtn.click() })
  expect(ref.scroller.scrollTop).toBe(2000)

  await act(async () => {
    setScrollMetrics(ref.scroller, { scrollHeight: 3200, clientHeight: 600 })
    setItems(['m1', 'm2', 'm3', 'm4'])
    resolveLoad()
    await nextFrame()
  })
  expect(ref.scroller.scrollTop).toBe(3200)
})

/** Opens a thread of 200px messages in a 600px view, `ids` being what is on screen so far. `run` stands for its first id and the next ones. */
async function openThread(sessionId: string, ids: string[], { run = [], ...state }: { ready?: boolean; complete?: boolean; run?: string[] } = {}): Promise<HTMLDivElement> {
  let ref!: HarnessRef
  const box = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 800, width: 800, height, x: 0, y: top, toJSON: () => ({}) })
  const place = (el: HTMLElement) => {
    const scroller = el.closest<HTMLElement>('.messages')!
    const rows = () => [...scroller.querySelectorAll('[data-run-id], [data-message-id]:not([hidden])')]
    el.getBoundingClientRect = () => el.hidden ? box(0, 0) : box(rows().indexOf(el) * 200 - scroller.scrollTop, 200)
    scroller.getBoundingClientRect = () => box(0, 600)
    setScrollMetrics(scroller, { scrollHeight: rows().length * 200, clientHeight: 600 })
  }
  await dom.render(
    <ScrollHarness sessionId={sessionId} deps={[ids.join()]} hasMore={false} loading={false} auto load={async () => {}} onRef={r => { ref = r }}
      extra={s => <button type="button" id="latest" onClick={s.latest}>Latest</button>} {...state}>
      {ids.map(id => <Fragment key={id}>
        {run[0] === id && <div data-run-id={id} ref={(el) => { if (el) place(el) }}>{run.length} messages</div>}
        <div data-message-id={id} hidden={run.includes(id)} ref={(el) => { if (el) place(el) }}>{id}</div>
      </Fragment>)}
    </ScrollHarness>
  )
  return ref.scroller
}
const tenMessages = Array.from({ length: 10 }, (_, i) => `m${i}`)

it('opens a cached conversation at its latest message while its history is still being read again', async () => {
  const opened = await openThread('cached-refresh-1', tenMessages, { complete: false })
  expect(opened.scrollTop).toBe(2000)
  // The refresh ends with one more message: still at the end.
  expect((await openThread('cached-refresh-1', [...tenMessages, 'm10'])).scrollTop).toBe(2200)
})

it('keeps the reading position when the conversation is left before it could be shown again', async () => {
  await dispatchScroll(await openThread('left-early-1', tenMessages), 1000)
  await dom.remount()
  // Back while the read is slow, then away again before anything is on screen.
  expect((await openThread('left-early-1', [], { ready: false, complete: false })).scrollTop).toBe(0)
  await dom.remount()
  expect((await openThread('left-early-1', tenMessages)).scrollTop).toBe(1000)
})

it('waits for the message being read when only live messages are on screen, unless the reader asks for the latest', async () => {
  await dispatchScroll(await openThread('partial-1', tenMessages), 1000)
  await dom.remount()
  await openThread('partial-1', ['m9'], { complete: false })
  expect((await openThread('partial-1', tenMessages)).scrollTop).toBe(1000)
  await dom.remount()
  await openThread('partial-1', ['m9'], { complete: false })
  await act(async () => { document.querySelector<HTMLButtonElement>('#latest')!.click() })
  expect((await openThread('partial-1', tenMessages)).scrollTop).toBe(2000)
})

it('returns to the line of the run when the message being read has been folded since', async () => {
  await dispatchScroll(await openThread('folded-1', tenMessages), 1000)
  await dom.remount()
  // m5 was at the top of the view. m4 to m6 now share one line, the fifth row.
  expect((await openThread('folded-1', tenMessages, { run: ['m4', 'm5', 'm6'] })).scrollTop).toBe(800)
})
