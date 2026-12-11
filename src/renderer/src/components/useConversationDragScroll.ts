import { useEffect, type RefObject } from 'react'

export const CONVERSATION_DRAG_TYPE = 'application/x-apex-conversation'

export function isConversationDrag(types: readonly string[], hasDraggedConversation: boolean): boolean {
  return hasDraggedConversation && types.includes(CONVERSATION_DRAG_TYPE) && !types.includes('Files') && !types.includes('text/uri-list')
}

/** Pixels per second, increasing toward an edge. Edge zones never overlap. */
export function conversationScrollSpeed(y: number, top: number, bottom: number): number {
  if (![y, top, bottom].every(Number.isFinite) || bottom <= top || y < top || y > bottom) return 0
  const edge = Math.min(64, (bottom - top) / 3)
  if (y < top + edge) return -480 * (1 - (y - top) / edge)
  if (y > bottom - edge) return 480 * (1 - (bottom - y) / edge)
  return 0
}

/** Kept separate from React so native drag lifecycle and frame timing can be tested. */
export function attachConversationDragScroll(
  list: HTMLElement,
  dragging: { current: string | null },
  host: Window = window
): () => void {
  let frame: number | null = null
  let previousTime: number | null = null
  let pointer: { x: number; y: number } | null = null
  let dropCleanup: ReturnType<typeof setTimeout> | null = null

  const pause = () => {
    if (frame !== null) host.cancelAnimationFrame(frame)
    frame = null
    previousTime = null
    pointer = null
  }
  const finish = () => {
    pause()
    if (dropCleanup !== null) clearTimeout(dropCleanup)
    dropCleanup = null
    dragging.current = null
  }
  const drop = () => {
    pause()
    // Capture must stop scrolling before the target handles the drop, but that
    // handler still needs the current id to validate the native payload.
    const id = dragging.current
    // Use a task: native dispatch can run microtasks between capture and target.
    if (dropCleanup !== null) clearTimeout(dropCleanup)
    dropCleanup = setTimeout(() => {
      if (dragging.current === id) dragging.current = null
      dropCleanup = null
    }, 0)
  }
  const speed = () => {
    if (!pointer || !dragging.current) return 0
    const bounds = list.getBoundingClientRect()
    if (pointer.x < bounds.left || pointer.x > bounds.right) return 0
    return conversationScrollSpeed(pointer.y, bounds.top, bounds.bottom)
  }
  const canScroll = (velocity: number) => velocity < 0
    ? list.scrollTop > 0
    : velocity > 0 && list.scrollTop < list.scrollHeight - list.clientHeight
  const tick = (time: number) => {
    frame = null
    const velocity = speed()
    if (!canScroll(velocity)) { pause(); return }
    if (previousTime !== null) {
      // Bound a delayed frame so returning from a stalled renderer cannot jump the list.
      const elapsed = Math.min(50, Math.max(0, time - previousTime)) / 1000
      list.scrollTop = Math.max(0, Math.min(list.scrollHeight - list.clientHeight, list.scrollTop + velocity * elapsed))
    }
    previousTime = time
    if (canScroll(velocity)) frame = host.requestAnimationFrame(tick)
    else pause()
  }
  const over = (event: DragEvent) => {
    if (!event.dataTransfer || !isConversationDrag(event.dataTransfer.types, !!dragging.current) || !list.contains(event.target as Node)) {
      pause()
      return
    }
    pointer = { x: event.clientX, y: event.clientY }
    const velocity = speed()
    if (!canScroll(velocity)) { pause(); return }
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    if (frame === null) frame = host.requestAnimationFrame(tick)
  }
  const leave = (event: DragEvent) => {
    if (event.relatedTarget && list.contains(event.relatedTarget as Node)) return
    const bounds = list.getBoundingClientRect()
    // Scrolling can replace the row under a stationary pointer and emit a
    // child dragleave with no relatedTarget. Keep that scroll uninterrupted.
    if (event.target === list || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY) ||
      event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) pause()
  }
  const key = (event: KeyboardEvent) => { if (event.key === 'Escape') finish() }
  const capture = { capture: true }
  host.addEventListener('dragover', over, capture)
  list.addEventListener('dragleave', leave)
  host.addEventListener('drop', drop, capture)
  host.addEventListener('dragend', finish, capture)
  host.addEventListener('keydown', key, capture)
  host.addEventListener('blur', finish)
  return () => {
    finish()
    host.removeEventListener('dragover', over, capture)
    list.removeEventListener('dragleave', leave)
    host.removeEventListener('drop', drop, capture)
    host.removeEventListener('dragend', finish, capture)
    host.removeEventListener('keydown', key, capture)
    host.removeEventListener('blur', finish)
  }
}

export function useConversationDragScroll(list: RefObject<HTMLElement | null>, dragging: RefObject<string | null>): void {
  useEffect(() => {
    if (list.current) return attachConversationDragScroll(list.current, dragging)
  }, [list, dragging])
}
