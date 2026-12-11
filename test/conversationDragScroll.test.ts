/// <reference lib="dom" />
import { afterEach, describe, expect, it } from 'vitest'
import { attachConversationDragScroll, CONVERSATION_DRAG_TYPE, conversationScrollSpeed, isConversationDrag } from '../src/renderer/src/components/useConversationDragScroll'

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

function setup(scrollTop = 100) {
  const host = new EventTarget()
  const frames = new Map<number, FrameRequestCallback>()
  let nextFrame = 0
  Object.assign(host, {
    requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame },
    cancelAnimationFrame: (id: number) => frames.delete(id)
  })
  const row = new EventTarget()
  const list = Object.assign(new EventTarget(), {
    scrollTop, scrollHeight: 2000, clientHeight: 400,
    getBoundingClientRect: () => ({ top: 100, bottom: 500, left: 0, right: 280 }),
    contains: (target: unknown) => target === list || target === row
  })
  const dragging = { current: 'conversation-1' as string | null }
  const cleanup = attachConversationDragScroll(list as unknown as HTMLElement, dragging, host as unknown as Window)
  cleanups.push(cleanup)
  const over = (y = 500, x = 140, types = [CONVERSATION_DRAG_TYPE], target: EventTarget = row) => {
    const event = new Event('dragover', { cancelable: true })
    const dataTransfer = { types, dropEffect: 'none' }
    Object.defineProperties(event, {
      target: { value: target }, clientX: { value: x }, clientY: { value: y }, dataTransfer: { value: dataTransfer }
    })
    host.dispatchEvent(event)
    return { event, dataTransfer }
  }
  const step = (time: number) => {
    const callbacks = [...frames.values()]
    frames.clear()
    for (const callback of callbacks) callback(time)
  }
  const key = (key: string) => host.dispatchEvent(Object.assign(new Event('keydown'), { key }))
  return { host, list, row, dragging, cleanup, over, step, key, frames }
}

describe('conversation drag edge speed', () => {
  it('ramps symmetrically inside the list and leaves the middle still', () => {
    expect(conversationScrollSpeed(100, 100, 500)).toBe(-480)
    expect(conversationScrollSpeed(132, 100, 500)).toBe(-240)
    expect(conversationScrollSpeed(164, 100, 500)).toBe(0)
    expect(conversationScrollSpeed(300, 100, 500)).toBe(0)
    expect(conversationScrollSpeed(436, 100, 500)).toBe(0)
    expect(conversationScrollSpeed(468, 100, 500)).toBe(240)
    expect(conversationScrollSpeed(500, 100, 500)).toBe(480)
  })

  it('does not scroll outside, with invalid bounds, or in overlapping short-list edge zones', () => {
    for (const args of [[99, 100, 500], [501, 100, 500], [100, 100, 100], [100, 500, 100], [NaN, 0, 500], [1, 0, Infinity]]) {
      expect(conversationScrollSpeed(args[0], args[1], args[2])).toBe(0)
    }
    expect(conversationScrollSpeed(130, 100, 160)).toBe(0)
    expect(conversationScrollSpeed(110, 100, 160)).toBe(-240)
    expect(conversationScrollSpeed(150, 100, 160)).toBe(240)
  })

  it('requires both the native conversation type and a current internal drag', () => {
    expect(isConversationDrag([CONVERSATION_DRAG_TYPE], true)).toBe(true)
    expect(isConversationDrag([CONVERSATION_DRAG_TYPE], false)).toBe(false)
    for (const types of [['Files'], ['text/uri-list'], ['text/plain'], [], [CONVERSATION_DRAG_TYPE, 'Files'], [CONVERSATION_DRAG_TYPE, 'text/uri-list']]) {
      expect(isConversationDrag(types, true)).toBe(false)
    }
  })
})

describe('native conversation drag scrolling', () => {
  it.each([60, 120])('keeps scrolling with a stationary pointer at %i Hz, based on elapsed time', (hz) => {
    const s = setup()
    const { event, dataTransfer } = s.over()
    expect(event.defaultPrevented).toBe(true)
    expect(dataTransfer.dropEffect).toBe('move')
    s.step(0)
    for (let i = 1; i <= hz; i++) s.step(i * 1000 / hz)
    expect(s.list.scrollTop).toBeCloseTo(580, 8)
    expect(s.frames.size).toBe(1)
  })

  it('does not restart timing or multiply loops on repeated native dragover events', () => {
    const s = setup()
    s.over()
    s.step(0)
    s.over()
    s.over()
    expect(s.frames.size).toBe(1)
    s.step(25)
    expect(s.list.scrollTop).toBe(112)
    s.over(100)
    s.step(50)
    expect(s.list.scrollTop).toBe(100)
  })

  it.each([0, 1600])('clamps at the %i boundary and stops scheduling frames', (boundary) => {
    const s = setup(boundary === 0 ? 2 : 1598)
    s.over(boundary === 0 ? 100 : 500)
    s.step(0)
    s.step(25)
    expect(s.list.scrollTop).toBe(boundary)
    expect(s.frames.size).toBe(0)
    s.over(boundary === 0 ? 100 : 500)
    expect(s.frames.size).toBe(0)
    s.over(boundary === 0 ? 500 : 100)
    expect(s.frames.size).toBe(1)
  })

  it('caps a delayed frame without changing the regular scroll speed', () => {
    const s = setup()
    s.over()
    s.step(0)
    s.step(5000)
    expect(s.list.scrollTop).toBe(124)
    s.step(5025)
    expect(s.list.scrollTop).toBe(136)
  })

  it.each([[300, 140], [99, 140], [501, 140], [500, -1], [500, 281]])('pauses at pointer (%i, %i) and can resume', (y, x) => {
    const s = setup()
    s.over()
    s.step(0)
    s.over(y, x)
    expect(s.frames.size).toBe(0)
    s.step(25)
    expect(s.list.scrollTop).toBe(100)
    expect(s.dragging.current).toBe('conversation-1')
    s.over()
    expect(s.frames.size).toBe(1)
  })

  it('pauses when an outside element receives the drag or the pointer leaves the list', () => {
    const s = setup()
    s.over()
    s.over(500, 140, [CONVERSATION_DRAG_TYPE], new EventTarget())
    expect(s.frames.size).toBe(0)
    s.over()
    s.list.dispatchEvent(Object.assign(new Event('dragleave'), { relatedTarget: s.row }))
    expect(s.frames.size).toBe(1)
    s.list.dispatchEvent(Object.assign(new Event('dragleave'), { relatedTarget: null }))
    expect(s.frames.size).toBe(0)
  })

  it('keeps scrolling when a scrolled-away child emits dragleave under the stationary pointer', () => {
    const s = setup()
    s.over()
    s.step(0)
    const leave = Object.assign(new Event('dragleave'), { relatedTarget: null, clientX: 140, clientY: 500 })
    Object.defineProperty(leave, 'target', { value: s.row })
    s.list.dispatchEvent(leave)
    expect(s.frames.size).toBe(1)
    s.step(25)
    expect(s.list.scrollTop).toBe(112)
  })

  it('never scrolls idle or external drags, and stops if the internal id disappears', () => {
    const s = setup()
    for (const types of [['Files'], ['text/uri-list'], ['text/plain'], [CONVERSATION_DRAG_TYPE, 'Files']]) {
      expect(s.over(500, 140, types).event.defaultPrevented).toBe(false)
      expect(s.frames.size).toBe(0)
    }
    s.dragging.current = null
    expect(s.over().event.defaultPrevented).toBe(false)
    expect(s.frames.size).toBe(0)
    s.dragging.current = 'conversation-1'
    s.over()
    s.step(0)
    s.dragging.current = null
    s.step(25)
    expect(s.list.scrollTop).toBe(100)
    expect(s.frames.size).toBe(0)
  })

  it.each(['dragend', 'blur', 'Escape', 'unmount'])('cancels scrolling and clears the drag on %s', (reason) => {
    const s = setup()
    s.over()
    s.step(0)
    if (reason === 'Escape') s.key('Escape')
    else if (reason === 'unmount') s.cleanup()
    else s.host.dispatchEvent(new Event(reason))
    expect(s.frames.size).toBe(0)
    expect(s.dragging.current).toBeNull()
    s.step(25)
    expect(s.list.scrollTop).toBe(100)
    expect(s.over().event.defaultPrevented).toBe(false)
    if (reason === 'unmount') {
      s.dragging.current = 'another-conversation'
      s.over()
      expect(s.frames.size).toBe(0)
    }
  })

  it('cancels immediately on drop while retaining the id for the target to validate', async () => {
    const s = setup()
    s.over()
    let targetId: string | null = null
    s.host.addEventListener('drop', (event) => { targetId = s.dragging.current; event.stopPropagation() })
    s.host.dispatchEvent(new Event('drop'))
    expect(s.frames.size).toBe(0)
    expect(targetId).toBe('conversation-1')
    await Promise.resolve()
    expect(s.dragging.current).toBe('conversation-1')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(s.dragging.current).toBeNull()
  })

  it('does not clear a newly started drag in deferred drop cleanup', async () => {
    const s = setup()
    s.host.dispatchEvent(new Event('drop'))
    s.dragging.current = 'another-conversation'
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(s.dragging.current).toBe('another-conversation')
  })
})
