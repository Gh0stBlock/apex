import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { isCustomFolderId, type ConversationFolderId } from '../../../shared/categories'
import { useI18n } from '../i18n'
import { AgentActivity } from './AgentActivity'
import { IconClock } from './icons'
import { MenuSurface } from './Menu'
import { useDragDismiss } from './ui'
import { CONVERSATION_DRAG_TYPE, isConversationDrag } from './useConversationDragScroll'

export interface FolderBarItem { id: ConversationFolderId; label: string; count: number; working?: boolean; attention?: boolean }
export interface RecentConversationItem { id: string; title: string; context: string }

/** Command + 1 to 9 jump to the folders in the order of the bar. */
export function folderBarShortcut(index: number): string | undefined {
  return index < 9 ? `⌘${index + 1}` : undefined
}

/**
 * Fixed shortcuts above the conversation list. A folder chip scrolls the whole list to that folder (the
 * rest stays one scroll away) and highlights while that folder is on screen; dropping a conversation on it
 * moves the conversation there. Recent opens a menu of the conversations opened last on this Mac.
 */
export const FolderBar = memo(function FolderBar({ items, current, recent, onJump, onOpenRecent, canDrop, onDrop }: {
  items: FolderBarItem[]; current?: ConversationFolderId; recent: RecentConversationItem[]
  onJump: (folder: ConversationFolderId) => void; onOpenRecent: (id: string) => void
  canDrop: (id?: string) => boolean; onDrop: (id: string, folder: ConversationFolderId) => void
}) {
  const { t } = useI18n()
  const [over, setOver] = useState<ConversationFolderId>()
  const [recentOpen, setRecentOpen] = useState(false)
  const [allFoldersOpen, setAllFoldersOpen] = useState(false)
  const [overflow, setOverflow] = useState({ left: false, right: false })
  const recentButton = useRef<HTMLButtonElement>(null)
  const overflowButton = useRef<HTMLButtonElement>(null)
  const scroller = useRef<HTMLDivElement>(null)

  const measureOverflow = useCallback(() => {
    const el = scroller.current
    if (!el) return
    const left = el.scrollLeft > 2, right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2
    setOverflow(prev => prev.left === left && prev.right === right ? prev : { left, right })
    const view = el.getBoundingClientRect()
    for (const chip of el.querySelectorAll('.folder-chip')) {
      const box = chip.getBoundingClientRect()
      chip.toggleAttribute('data-clipped', box.right > view.right + 1 && box.left < view.right || box.left < view.left - 1 && box.right > view.left)
    }
  }, [])

  useEffect(() => {
    const el = scroller.current
    if (!el) return
    measureOverflow()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measureOverflow) : undefined
    observer?.observe(el)
    el.addEventListener('scroll', measureOverflow, { passive: true })
    return () => { observer?.disconnect(); el.removeEventListener('scroll', measureOverflow) }
  }, [measureOverflow])

  const itemsLayoutKey = items.map(i => `${i.id}:${i.label}:${i.working ? 1 : 0}:${i.attention ? 1 : 0}`).join('|')
  useEffect(() => { measureOverflow() }, [itemsLayoutKey, measureOverflow])
  useDragDismiss(!!over, () => setOver(undefined), { blur: false, escape: false })

  const displayLabel = (item: FolderBarItem) => isCustomFolderId(item.id) ? item.label : t(item.label)
  const hasOverflow = overflow.left || overflow.right

  return (
    <div className="folder-bar-wrap">
      <div ref={scroller} className="folder-bar" role="group" aria-label={t('Aller à un dossier', 'Go to a folder')}>
        <button ref={recentButton} type="button" className="folder-chip folder-chip-recent" aria-haspopup="menu" aria-expanded={recentOpen}
          title={t('Conversations ouvertes récemment sur ce Mac', 'Conversations recently opened on this Mac')} onClick={() => setRecentOpen(o => !o)}>
          <IconClock width={12} height={12} aria-hidden="true" /><span className="folder-chip-label">{t('Récents', 'Recent')}</span>
        </button>
        {recentOpen && (
          <MenuSurface role="menu" width={300} anchor={recentButton} onClose={() => setRecentOpen(false)}>
            <div className="popover-title">{t('Ouvertes récemment sur ce Mac', 'Recently opened on this Mac')}</div>
            {recent.map(item => (
              <button key={item.id} type="button" role="menuitem" tabIndex={-1} className="popover-item recent-menu-item" onClick={() => { setRecentOpen(false); onOpenRecent(item.id) }}>
                <span className="popover-item-main"><span className="recent-menu-title">{item.title}</span><span className="popover-item-hint">{item.context}</span></span>
              </button>
            ))}
            {!recent.length && <p className="recent-menu-empty">{t('Les conversations que tu ouvres apparaîtront ici.', 'Conversations you open will appear here.')}</p>}
          </MenuSurface>
        )}
        {items.map((item, index) => {
          const label = displayLabel(item), shortcut = folderBarShortcut(index)
          const details = [`${item.count} ${t('conversation(s)', 'conversation(s)')}`, item.working && t('travail en cours', 'work in progress'), item.attention && t('attention requise', 'attention needed'), shortcut].filter(Boolean).join(' · ')
          return (
            <button key={item.id} type="button" className={`folder-chip${over === item.id ? ' drag-over' : ''}`} aria-current={current === item.id ? 'location' : undefined}
              title={`${label} · ${details}`} aria-keyshortcuts={shortcut ? `Meta+${index + 1}` : undefined} onClick={() => onJump(item.id)}
              onDragOver={e => { if (!isConversationDrag(e.dataTransfer.types, canDrop())) { setOver(undefined); return } e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setOver(item.id) }}
              onDragLeave={() => setOver(undefined)}
              onDrop={e => {
                setOver(undefined)
                const id = e.dataTransfer.getData(CONVERSATION_DRAG_TYPE)
                if (!id || !isConversationDrag(e.dataTransfer.types, canDrop(id))) return
                e.preventDefault(); onDrop(id, item.id)
              }}>
              <span className="folder-chip-label">{label}</span>
              {item.working && <AgentActivity small />}
              {item.attention && <span className="folder-chip-attention" aria-hidden="true" />}
            </button>
          )
        })}
      </div>
      {hasOverflow && items.length > 0 && (
        <>
          <button ref={overflowButton} type="button" className="folder-bar-overflow" aria-haspopup="menu" aria-expanded={allFoldersOpen}
            aria-label={t('Tous les dossiers', 'All folders')} title={t('Tous les dossiers', 'All folders')} onClick={() => setAllFoldersOpen(o => !o)}>»</button>
          {allFoldersOpen && (
            <MenuSurface role="menu" width={240} anchor={overflowButton} align="right" onClose={() => setAllFoldersOpen(false)}>
              <div className="popover-title">{t('Tous les dossiers', 'All folders')}</div>
              {items.map((item, index) => (
                <button key={item.id} type="button" role="menuitem" tabIndex={-1} className="popover-item folder-overflow-item" onClick={() => { setAllFoldersOpen(false); onJump(item.id) }}>
                  <span className="popover-item-main">
                    <span>{displayLabel(item)}</span>
                    <span className="popover-item-hint">{[String(item.count), folderBarShortcut(index)].filter(Boolean).join(' · ')}</span>
                  </span>
                </button>
              ))}
            </MenuSurface>
          )}
        </>
      )}
    </div>
  )
})
