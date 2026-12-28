import { useCallback, useLayoutEffect, useRef, useState, type WheelEvent } from 'react'

const BOTTOM_FOLLOW_THRESHOLD = 80
const TOP_LOAD_THRESHOLD = 200
const MIN_GROWTH_NO_COOLDOWN = 20
const EMPTY_LOAD_COOLDOWN_MS = 500

type AnchorAttr = 'data-message-id' | 'data-turn-id'
interface Anchor { attr: AnchorAttr; id: string; offset: number }
/** `turn`: where the turn being read was, for when the message itself comes back folded in its closed work box. */
interface Position { top: number; follow: boolean; anchor?: Anchor; turn?: Anchor }
interface PendingPreserve { anchor?: Anchor; scrollHeight: number; scrollTop: number; done: boolean }
export interface EarlierHistoryOptions { hasMore: boolean; loading: boolean; auto?: boolean; load: () => Promise<void> }

const positions = new Map<string, Position>()
/** The message the reader left this conversation on, unless they were following its end. */
export const savedAnchor = (id: string): string | undefined => { const saved = positions.get(id); return saved?.follow ? undefined : saved?.anchor?.id }
const anchorKey = (attr: AnchorAttr) => attr === 'data-message-id' ? 'messageId' : 'turnId'

function findAnchor(element: HTMLElement, attr: AnchorAttr, withinViewport: boolean): Anchor | undefined {
  const rect = element.getBoundingClientRect(), key = anchorKey(attr)
  const node = [...element.querySelectorAll<HTMLElement>(`[${attr}]`)].find(item => {
    const box = item.getBoundingClientRect()
    return box.bottom > rect.top && (!withinViewport || box.top < rect.bottom)
  })
  return node?.dataset[key] ? { attr, id: node.dataset[key]!, offset: node.getBoundingClientRect().top - rect.top } : undefined
}

const anchorFor = (element: HTMLElement): Anchor | undefined =>
  findAnchor(element, 'data-message-id', true) ?? findAnchor(element, 'data-turn-id', false)

/** A message folded since it was the anchor stands on the line of its run, the nearest one before it (`Traffic.tsx`). */
const foldedInto = (element: HTMLElement, node: HTMLElement): HTMLElement | undefined =>
  [...element.querySelectorAll<HTMLElement>('[data-run-id]')].findLast(line => line.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)

function restoreAnchor(element: HTMLElement, anchor: Anchor): boolean {
  const key = anchorKey(anchor.attr)
  const node = [...element.querySelectorAll<HTMLElement>(`[${anchor.attr}]`)].find(item => item.dataset[key] === anchor.id)
  if (!node) return false
  const row = node.closest('[hidden]') ? foldedInto(element, node) : node
  if (!row) return false
  // A turn that lost its open work box can now be shorter than what was above the reader: it is shown from its top.
  const box = row.getBoundingClientRect(), offset = anchor.attr === 'data-turn-id' && -anchor.offset >= box.height ? 0 : anchor.offset
  element.scrollTop += box.top - element.getBoundingClientRect().top - offset
  return true
}

function hasScrollableUpwardAncestor(target: EventTarget | null, boundary: HTMLElement): boolean {
  for (let node = target instanceof HTMLElement ? target : null; node && node !== boundary; node = node.parentElement) {
    if (node.scrollTop > 0 && node.scrollHeight > node.clientHeight) return true
  }
  return false
}

/**
 * Follow only while the reader is at the end. Scrolling near the top loads earlier history while keeping the visible message anchored.
 * `ready` means messages are on screen, `complete` that their read has finished: a cached thread is positioned at once,
 * without waiting for a refresh that can be slow or fail.
 */
export function useConversationScroll(id: string, ready: boolean, changes: readonly unknown[], earlier?: EarlierHistoryOptions, complete = true) {
  const scroller = useRef<HTMLDivElement>(null)
  const follow = useRef(positions.get(id)?.follow ?? true)
  const restoring = useRef(true)
  const lastScrollTop = useRef(0)
  const preserving = useRef<PendingPreserve | null>(null)
  const loadingEarlierRef = useRef(false)
  const cooldownUntil = useRef(0)
  const restoreFrame = useRef<{ id: number; resolve: () => void } | null>(null)
  const earlierRef = useRef(earlier)
  earlierRef.current = earlier

  const [atBottom, setAtBottom] = useState(follow.current)
  const [loadingEarlier, setLoadingEarlier] = useState(false)

  const setFollowState = useCallback((value: boolean) => {
    follow.current = value
    setAtBottom(value)
  }, [])

  const syncBottom = useCallback((element: HTMLElement) => {
    const bottom = element.scrollHeight - element.scrollTop - element.clientHeight < BOTTOM_FOLLOW_THRESHOLD
    if (follow.current !== bottom) { follow.current = bottom; setAtBottom(bottom) }
    return bottom
  }, [])

  const cancelPendingFrame = useCallback(() => {
    if (!restoreFrame.current) return
    cancelAnimationFrame(restoreFrame.current.id)
    restoreFrame.current.resolve()
    restoreFrame.current = null
  }, [])

  const applyPreserve = useCallback((element: HTMLElement, pending: PendingPreserve) => {
    if (!pending.anchor || !restoreAnchor(element, pending.anchor)) {
      element.scrollTop = pending.scrollTop + Math.max(0, element.scrollHeight - pending.scrollHeight)
    }
    lastScrollTop.current = element.scrollTop
    pending.scrollHeight = element.scrollHeight
    pending.scrollTop = element.scrollTop
    pending.anchor = anchorFor(element)
  }, [])

  const preserve = useCallback(async (action: () => Promise<void>) => {
    const element = scroller.current
    setFollowState(false)
    cancelPendingFrame()
    if (element) preserving.current = { anchor: anchorFor(element), scrollHeight: element.scrollHeight, scrollTop: element.scrollTop, done: false }
    try { await action() } finally {
      if (preserving.current) preserving.current.done = true
      await new Promise<void>(resolve => {
        const frameId = requestAnimationFrame(() => {
          restoreFrame.current = null
          const pending = preserving.current
          if (pending && scroller.current === element && element) {
            applyPreserve(element, pending)
            preserving.current = null
            syncBottom(element)
          }
          resolve()
        })
        restoreFrame.current = { id: frameId, resolve }
      })
    }
  }, [applyPreserve, cancelPendingFrame, setFollowState, syncBottom])

  const loadEarlier = useCallback(() => {
    const config = earlierRef.current, element = scroller.current
    if (!config?.hasMore || config.loading || loadingEarlierRef.current || restoring.current || !element) return
    loadingEarlierRef.current = true
    setLoadingEarlier(true)
    const startHeight = element.scrollHeight
    void preserve(config.load).finally(() => {
      loadingEarlierRef.current = false
      if (scroller.current === element) {
        setLoadingEarlier(false)
        cooldownUntil.current = element.scrollHeight - startHeight < MIN_GROWTH_NO_COOLDOWN ? Date.now() + EMPTY_LOAD_COOLDOWN_MS : 0
      }
    })
  }, [preserve])

  const triggerEarlier = useCallback(() => {
    const config = earlierRef.current
    if (!config || config.auto === false || Date.now() < cooldownUntil.current) return
    loadEarlier()
  }, [loadEarlier])

  const onScroll = useCallback(() => {
    const element = scroller.current
    if (!element) return
    const prevTop = lastScrollTop.current, currentTop = element.scrollTop
    lastScrollTop.current = currentTop
    syncBottom(element)
    if (preserving.current && !preserving.current.done) {
      preserving.current.anchor = anchorFor(element)
      preserving.current.scrollHeight = element.scrollHeight
      preserving.current.scrollTop = currentTop
      return
    }
    if (!restoring.current && currentTop < prevTop && currentTop <= TOP_LOAD_THRESHOLD) triggerEarlier()
  }, [syncBottom, triggerEarlier])

  const onWheel = useCallback((event: WheelEvent<HTMLDivElement>) => {
    const element = scroller.current
    if (!element || restoring.current || event.deltaY >= 0 || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
    if (element.scrollTop > TOP_LOAD_THRESHOLD || hasScrollableUpwardAncestor(event.target, element)) return
    triggerEarlier()
  }, [triggerEarlier])

  /** Puts the reader back where they were, or at the end when they follow it. Runs after each change of what is drawn. */
  const settle = useCallback(() => {
    const element = scroller.current
    if (!element || !ready) return
    if (restoring.current) {
      const previous = positions.get(id)
      if (previous && !previous.follow) {
        if (!previous.anchor || !restoreAnchor(element, previous.anchor)) {
          // The message being read is not there yet: keep its saved place until the read finishes.
          if (!complete) return
          if (!previous.turn || !restoreAnchor(element, previous.turn)) element.scrollTop = previous.top
        }
        restoring.current = false
        lastScrollTop.current = element.scrollTop
        setFollowState(false)
        return
      }
      restoring.current = false
    }
    if (preserving.current) {
      applyPreserve(element, preserving.current)
      if (preserving.current.done) { preserving.current = null; syncBottom(element) }
      return
    }
    const selection = window.getSelection()
    if (follow.current && (!selection || selection.isCollapsed)) {
      element.scrollTop = element.scrollHeight
      lastScrollTop.current = element.scrollTop
    }
  }, [id, ready, complete, applyPreserve, setFollowState, syncBottom])
  useLayoutEffect(settle, [settle, ...changes])

  useLayoutEffect(() => {
    const element = scroller.current
    return () => {
      cancelPendingFrame()
      // Left before it was positioned: its scroll offset is still 0, not a place the reader chose.
      if (!element || restoring.current) return
      positions.delete(id)
      positions.set(id, { top: element.scrollTop, follow: follow.current, anchor: anchorFor(element), turn: findAnchor(element, 'data-turn-id', false) })
      while (positions.size > 128) positions.delete(positions.keys().next().value!)
    }
  }, [cancelPendingFrame, id])

  /** Keeps the message being read in place through the next change, when that change adds turns above it. */
  const hold = useCallback(() => {
    const element = scroller.current
    if (element && !follow.current && !restoring.current && !preserving.current) preserving.current = { anchor: anchorFor(element), scrollHeight: element.scrollHeight, scrollTop: element.scrollTop, done: true }
  }, [])
  const pauseFollow = useCallback(() => setFollowState(false), [setFollowState])
  const latest = useCallback(() => {
    const element = scroller.current
    preserving.current = null
    restoring.current = false
    cancelPendingFrame()
    if (element) { element.scrollTop = element.scrollHeight; lastScrollTop.current = element.scrollTop; setFollowState(true) }
  }, [cancelPendingFrame, setFollowState])

  return { scroller, atBottom, loadingEarlier, onScroll, onWheel, pauseFollow, latest, preserve, loadEarlier, settle, hold }
}
