import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { ConversationAttention } from '../../../shared/attention'
import { categoryExpanded, conversationFolderLabel, type ConversationFolderId } from '../../../shared/categories'
import { useI18n } from '../i18n'
import { AgentActivity } from './AgentActivity'
import { IconChevron, IconDots, IconFolder, IconFolderOpen, IconPlus, IconSort } from './icons'
import { useDragDismiss } from './ui'
import { CONVERSATION_DRAG_TYPE, isConversationDrag } from './useConversationDragScroll'

export { CONVERSATION_DRAG_TYPE } from './useConversationDragScroll'

const ATTENTION_REASONS: Record<string, readonly [string, string]> = {
  waiting: ['Réponse ou autorisation attendue', 'Waiting for an answer or approval'],
  limited: ['Limite du compte', 'Account limit'],
  unconfirmed: ['État non confirmé', 'Status unconfirmed']
}

interface Props {
  category: ConversationFolderId
  label?: string
  onMenu?: (x: number, y: number) => void
  count: number
  working?: boolean
  attention?: ConversationAttention[]
  manualOrder?: boolean
  onResetOrder?: () => void
  collapsed?: boolean
  search: string
  onToggle: () => void
  onNew: () => void
  canDrop: (id?: string) => boolean
  onDrop: (id: string) => void
  children: ReactNode
}

export function ConversationCategoryGroup({
  category, label: givenLabel, onMenu, count, working = false, attention = [], manualOrder = false,
  onResetOrder, collapsed, search, onToggle, onNew, canDrop, onDrop, children
}: Props) {
  const { t } = useI18n()
  const [over, setOver] = useState(false)
  const [searchCollapsed, setSearchCollapsed] = useState(false)
  const [animate, setAnimate] = useState(false)
  const [contentHeight, setContentHeight] = useState(0)
  const innerRef = useRef<HTMLDivElement>(null)
  const measuredHeight = useRef(-1)
  const searching = !!search.trim()
  // An empty folder is only its heading: still there to receive a conversation, without a box around nothing.
  const expanded = !!count && categoryExpanded(collapsed, search) && !(searching && searchCollapsed)

  useLayoutEffect(() => { setSearchCollapsed(false); setAnimate(false) }, [search])
  useLayoutEffect(() => {
    const inner = innerRef.current
    if (!inner) return
    const measure = () => {
      const height = inner.getBoundingClientRect().height
      if (Math.abs(height - measuredHeight.current) < 0.5) return
      measuredHeight.current = height
      setContentHeight(height)
      // Resize visible lists immediately, but let a fold finish while its page resets.
      if (!inner.parentElement?.hasAttribute('inert')) setAnimate(false)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(inner)
    return () => observer.disconnect()
  }, [])
  useDragDismiss(over, () => setOver(false))

  const label = givenLabel ?? conversationFolderLabel(category)
  const headingId = `category-heading-${category}`, contentId = `category-content-${category}`
  const Heading = count ? 'button' : 'div'
  const attentionText = !expanded && attention.length
    ? [t('Attention requise', 'Attention needed'), ...attention.map(item => `${item.title} : ${t(...(ATTENTION_REASONS[item.reason] ?? (['Erreur à vérifier', 'Error to review'] as const)))}`)].join('\n')
    : undefined

  return (
    <section className={`group category-group${over ? ' drag-over' : ''}`} data-category={category}
      data-animate={animate && !searching} data-expanded={expanded} data-empty={!count || undefined} data-manual-order={manualOrder} aria-labelledby={headingId}
      onDragOverCapture={e => { if ((e.target as HTMLElement).closest('.row')) setOver(false) }}
      onDragOver={e => { if (!isConversationDrag(e.dataTransfer.types, canDrop())) { setOver(false); return } e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setOver(true) }}
      onDragLeave={e => { if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setOver(false) }}
      onDrop={e => {
        setOver(false)
        const id = e.dataTransfer.getData(CONVERSATION_DRAG_TYPE)
        if (!id || !isConversationDrag(e.dataTransfer.types, canDrop(id))) return
        e.preventDefault(); e.stopPropagation(); onDrop(id)
      }}>
      <h3 className="category-heading" onContextMenu={onMenu ? e => { e.preventDefault(); e.stopPropagation(); onMenu(e.clientX, e.clientY) } : undefined}>
        <Heading {...(count ? { type: 'button' as const, 'aria-expanded': expanded, 'aria-controls': contentId } : {})} id={headingId} className="category-toggle"
          title={attentionText ?? `${count ? '' : `${t('Aucune conversation')}. `}${t('Déposer une conversation dans', 'Drop a conversation into')} ${label}`} aria-description={attentionText ?? (count ? undefined : t('Aucune conversation'))}
          onClick={count ? e => { setAnimate(e.detail > 0 && !searching); if (searching) setSearchCollapsed(v => !v); else onToggle() } : undefined}>
          <IconChevron className="category-chevron" aria-hidden="true" />
          {expanded ? <IconFolderOpen className="category-folder" aria-hidden="true" /> : <IconFolder className="category-folder" aria-hidden="true" />}
          <span className="category-label">{label}</span>
          <span className="category-drop-hint" aria-hidden="true">{t('Déposer ici', 'Drop here')}</span>
          {working && !expanded && <AgentActivity small label={t('Travail en cours dans ce dossier', 'Work in progress in this folder')} />}
          {attentionText && <span className="category-attention" role="img" aria-label={t('Attention requise', 'Attention needed')} title={attentionText} />}
        </Heading>
        {manualOrder && <button type="button" className="category-sort-reset" aria-label={`${t('Revenir aux conversations les plus récentes', 'Reset to most recent conversations')} · ${label}`} title={t('Le travail en cours reste en haut. Revenir au tri récent dans chaque section.', 'Work in progress stays at the top. Reset manual order within each section.')} onClick={onResetOrder}><IconSort width={13} height={13} aria-hidden="true" /></button>}
        {onMenu && <button type="button" className="category-menu" aria-label={`${t('Actions du dossier', 'Folder actions')} ${label}`} aria-haspopup="menu" onClick={e => { const b = e.currentTarget.getBoundingClientRect(); onMenu(b.left, b.bottom) }}><IconDots width={14} height={14} aria-hidden="true" /></button>}
        <button type="button" className="category-new" title={`${t('Nouvelle conversation')} · ${label}`} aria-label={`${t('Nouvelle conversation')} · ${label}`} onClick={onNew}><IconPlus width={14} height={14} /></button>
      </h3>
      <div id={contentId} className="category-content" inert={!expanded} aria-hidden={!expanded}
        style={{ height: expanded ? contentHeight : 0, opacity: expanded ? 1 : 0 }}
        onTransitionEnd={e => { if (e.target === e.currentTarget && e.propertyName === 'height') setAnimate(false) }}>
        <div ref={innerRef} className="category-content-inner">
          {children}
        </div>
      </div>
    </section>
  )
}
