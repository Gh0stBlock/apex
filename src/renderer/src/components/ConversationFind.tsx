import { useEffect, useRef, useState, type RefObject } from 'react'
import { findSegmentRanges, MAX_CONVERSATION_FIND_MATCHES } from '../../../shared/conversationFind'
import { useI18n } from '../i18n'
import { IconChevronDown, IconSearch, IconX } from './icons'

export const OPEN_CONVERSATION_FIND = 'apex:conversation-find'

const SKIP_SELECTOR = '.message-copy, .read-code, .message-check-delivery, .message-delivery, button.tool-head, .bubble-disclosure-kind, .bubble-disclosure-meta, .bubble-disclosure-preview, .bubble-disclosure-footer, .bubble-source-link, .bubble-long-toggle'
const HIGHLIGHT_ALL = 'conv-find'
const HIGHLIGHT_ACTIVE = 'conv-find-active'

interface DomMatch { messageId: string; element: HTMLElement; range: Range }

function clearHighlights(): void {
  const highlights = (globalThis as any).CSS?.highlights
  if (!highlights) return
  highlights.delete(HIGHLIGHT_ALL)
  highlights.delete(HIGHLIGHT_ACTIVE)
}

function applyHighlights(matches: readonly DomMatch[], activeIndex: number): void {
  const highlights = (globalThis as any).CSS?.highlights
  const HighlightCtor = (globalThis as any).Highlight
  if (!highlights || typeof HighlightCtor !== 'function') return
  if (!matches.length) { clearHighlights(); return }
  const rest = matches.filter((_, i) => i !== activeIndex).map(m => m.range)
  if (rest.length) highlights.set(HIGHLIGHT_ALL, new HighlightCtor(...rest)); else highlights.delete(HIGHLIGHT_ALL)
  const current = matches[activeIndex]
  if (current) highlights.set(HIGHLIGHT_ACTIVE, new HighlightCtor(current.range)); else highlights.delete(HIGHLIGHT_ACTIVE)
}

function collectMatches(container: HTMLElement, query: string): { matches: DomMatch[]; truncated: boolean } {
  if (!query.trim()) return { matches: [], truncated: false }
  const messages = [...container.querySelectorAll<HTMLElement>('[data-message-id]')]
  const matches: DomMatch[] = []
  let truncated = false

  for (let m = 0; m < messages.length; m++) {
    const element = messages[m], messageId = element.dataset.messageId
    if (!messageId) continue
    const nodes: Text[] = [], segments: string[] = []
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement
        if (!parent || parent.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT
        return node.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
      }
    })
    for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
      nodes.push(cur as Text)
      segments.push(cur.nodeValue ?? '')
    }
    if (!nodes.length) continue
    const found = findSegmentRanges(segments, query, MAX_CONVERSATION_FIND_MATCHES - matches.length)
    for (const hit of found.matches) {
      const range = document.createRange()
      range.setStart(nodes[hit.startSegment], hit.startOffset)
      range.setEnd(nodes[hit.endSegment], hit.endOffset)
      matches.push({ messageId, element, range })
    }
    if (found.truncated || matches.length >= MAX_CONVERSATION_FIND_MATCHES) {
      truncated = found.truncated || m < messages.length - 1
      break
    }
  }
  return { matches, truncated }
}

function scrollToMatch(scroller: HTMLElement, match: DomMatch): void {
  const scrollRange = (): boolean => {
    const rect = match.range.getBoundingClientRect?.()
    const host = scroller.getBoundingClientRect?.()
    if (rect && host && (rect.height > 0 || rect.width > 0) && host.height > 0) {
      const top = scroller.scrollTop + (rect.top - host.top) - host.height / 2 + rect.height / 2
      scroller.scrollTo?.({ top: Math.max(0, top), behavior: 'smooth' })
      return true
    }
    return false
  }
  if (scrollRange()) return
  match.element.scrollIntoView?.({ block: 'center' })
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      if (scroller.isConnected && match.element.isConnected) scrollRange()
    })
  }
}

export function ConversationFindToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { t } = useI18n()
  return (
    <button type="button" className={`icon-button conv-find-toggle no-drag${open ? ' active' : ''}`}
      aria-pressed={open} aria-label={t('Rechercher dans la conversation', 'Find in conversation')}
      title={t('Rechercher dans la conversation (⌘F)', 'Find in conversation (⌘F)')} aria-keyshortcuts="Meta+F" onClick={onToggle}>
      <IconSearch width={15} height={15} aria-hidden="true" />
    </button>
  )
}

export function ConversationFindBar({
  open, focusTick, scroller, contentKey, hasMore, loadingEarlier, onLoadEarlier, onPauseFollow, onActiveMessage, onClose
}: {
  open: boolean; focusTick: number; scroller: RefObject<HTMLDivElement | null>; contentKey: string
  hasMore: boolean; loadingEarlier: boolean; onLoadEarlier: () => void; onPauseFollow: () => void
  onActiveMessage: (id: string | undefined) => void; onClose: () => void
}) {
  const { t } = useI18n()
  const inputRef = useRef<HTMLInputElement>(null)
  const matchesRef = useRef<DomMatch[]>([])
  const [query, setQuery] = useState('')
  const [total, setTotal] = useState(0)
  const [truncated, setTruncated] = useState(false)
  const [index, setIndex] = useState(0)
  const [navTick, setNavTick] = useState(0)

  useEffect(() => {
    if (!open || !inputRef.current) return
    inputRef.current.focus()
    inputRef.current.select()
  }, [open, focusTick])

  useEffect(() => {
    const host = open ? scroller.current : null
    if (!host || !query.trim()) {
      matchesRef.current = []; setTotal(0); setTruncated(false); setIndex(0)
      onActiveMessage(undefined); clearHighlights()
      return
    }
    const { matches, truncated: capped } = collectMatches(host, query)
    matchesRef.current = matches
    setTotal(matches.length)
    setTruncated(capped)
    setIndex(prev => (!matches.length || prev >= matches.length) ? 0 : prev)
  }, [open, query, contentKey])

  useEffect(() => {
    if (!open) return
    const matches = matchesRef.current
    if (!matches.length) { onActiveMessage(undefined); clearHighlights(); return }
    const clamped = ((index % matches.length) + matches.length) % matches.length
    applyHighlights(matches, clamped)
    onActiveMessage(matches[clamped].messageId)
  }, [open, index, total, query, contentKey])

  useEffect(() => {
    if (!open || !query.trim()) return
    const matches = matchesRef.current, host = scroller.current
    if (!matches.length || !host) return
    onPauseFollow()
    scrollToMatch(host, matches[((index % matches.length) + matches.length) % matches.length])
  }, [open, query, index, navTick])

  useEffect(() => () => clearHighlights(), [])
  if (!open) return null

  const step = (delta: number) => {
    const count = matchesRef.current.length
    if (!count) return
    setIndex(prev => ((prev + delta) % count + count) % count)
    setNavTick(n => n + 1)
  }

  const trimmed = query.trim()
  const countLabel = !trimmed ? '' : total === 0 ? t('0 résultat', 'No matches') : `${index + 1} / ${total}${truncated ? '+' : ''}`

  return (
    <div className="conv-find-bar" role="search" aria-label={t('Rechercher dans la conversation', 'Find in conversation')}>
      <IconSearch width={14} height={14} className="conv-find-icon" aria-hidden="true" />
      <input id="conversation-find-input" ref={inputRef} type="search" value={query}
        placeholder={t('Rechercher dans le fil…', 'Find in conversation…')}
        aria-label={t('Mot à rechercher dans la conversation', 'Search text in conversation')}
        onChange={e => { setQuery(e.target.value); setIndex(0) }}
        onKeyDown={e => {
          if (e.key === 'Escape') { e.preventDefault(); onClose() }
          else if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1) }
        }} />
      {countLabel && <span className={`conv-find-count${total === 0 ? ' empty' : ''}`} role="status">{countLabel}</span>}
      {hasMore && trimmed && (
        <button type="button" className="conv-find-more" disabled={loadingEarlier}
          title={t('Charger les messages plus anciens pour étendre la recherche', 'Load earlier messages to search further back')} onClick={onLoadEarlier}>
          {loadingEarlier ? t('…', '…') : t('Plus anciens', 'Earlier')}
        </button>
      )}
      <button type="button" className="conv-find-nav" disabled={total === 0} aria-label={t('Résultat précédent', 'Previous match')} title={t('Résultat précédent (⇧↵)', 'Previous match (⇧↵)')} onClick={() => step(-1)}>
        <IconChevronDown width={14} height={14} className="conv-find-up" aria-hidden="true" />
      </button>
      <button type="button" className="conv-find-nav" disabled={total === 0} aria-label={t('Résultat suivant', 'Next match')} title={t('Résultat suivant (↵)', 'Next match (↵)')} onClick={() => step(1)}>
        <IconChevronDown width={14} height={14} aria-hidden="true" />
      </button>
      <button type="button" className="conv-find-nav" aria-label={t('Fermer la recherche', 'Close find bar')} title={t('Fermer (Échap)', 'Close (Esc)')} onClick={onClose}>
        <IconX width={13} height={13} aria-hidden="true" />
      </button>
    </div>
  )
}
