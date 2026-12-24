import { memo, useCallback, useEffect, useId, useRef, useState } from 'react'
import { ACTIVITY_LABELS, conversationActivity } from '../../../shared/activity'
import { automaticCategory, CATEGORY_LABELS, isConversationCategory } from '../../../shared/categories'
import { conversationDropPlacement, type ConversationDropTarget, type DropPlacement } from '../../../shared/conversationOrder'
import type { Account, BackgroundWorkState, SessionStatus, SessionSummary } from '../../../shared/types'
import { useI18n } from '../i18n'
import { api, openLocalServer, select, toast } from '../store'
import { folderName, relative, shortPath } from '../util'
import { AgentActivity } from './AgentActivity'
import { Badge } from './Badge'
import { GroupStatusCard } from './GroupStatusCard'
import { IconChevronDown, IconPin } from './icons'
import { LocalServerBadge, useLocalServers } from './LocalServerBadge'
import { PullRequestBadge, usePullRequests } from './PullRequestBadge'
import { errorText, useDragDismiss } from './ui'
import { CONVERSATION_DRAG_TYPE, isConversationDrag } from './useConversationDragScroll'

interface RowProps {
  s: SessionSummary
  account: Account | undefined
  active: boolean
  status: SessionStatus
  unread: boolean
  error?: boolean
  attentionSeen?: boolean
  background?: BackgroundWorkState
  /** Present when this conversation organizes others. Signals summarize the group while it is folded. */
  group?: { count: number; expanded: boolean; working: boolean; attention: boolean; unread: boolean; onToggle: () => void; members?: SessionSummary[]; statusPinned?: boolean; onStatusClose?: () => void }
  renaming: boolean
  /** Minute tick: unchanged rows still refresh their relative time ("2 min ago") once a minute. */
  clock?: number
  onRenamed: (title: string | null) => void
  onMenu: (x: number, y: number) => void
  onDragging: (id: string | null) => void
  canGroup?: (sourceId?: string) => boolean
  onGroup?: (sourceId: string) => void
  canReorder?: (sourceId?: string) => boolean
  onReorder?: (sourceId: string, placement: DropPlacement) => void
  onNudge?: (direction: -1 | 1) => void
}

export const ConversationRow = memo(function ConversationRow({
  s, account, active, status, unread, error, attentionSeen, background, group, renaming,
  onRenamed, onMenu, onDragging, canGroup, onGroup, canReorder, onReorder, onNudge
}: RowProps) {
  const { t } = useI18n()
  const suppressClickUntil = useRef(0)
  const row = useRef<HTMLDivElement>(null)
  const pullRequests = usePullRequests(row, s.id, s.lastActivityAt)
  const localServers = useLocalServers(row, s.id, s.lastActivityAt, group?.count)
  const [dragging, setDragging] = useState(false)
  const [dropSide, setDropSide] = useState<ConversationDropTarget | null>(null)
  const placement = (y: number, bounds: { top: number; height: number }, id?: string) => conversationDropPlacement(y, bounds.top, bounds.height, {
    group: !renaming && !!onGroup && (canGroup?.(id) ?? false),
    reorder: !renaming && !!onReorder && (canReorder?.(id) ?? false)
  })
  const finishDrag = useCallback(() => { suppressClickUntil.current = Date.now() + 300; setDragging(false); onDragging(null) }, [onDragging])
  useDragDismiss(!!dropSide, () => setDropSide(null))
  useDragDismiss(dragging, finishDrag, { drop: false })

  const activity = conversationActivity(s, { status, error, background }), busy = activity.running
  const computedFolder = t(CATEGORY_LABELS[automaticCategory(s)])
  const fixedFolder = s.categoryOverride ? (isConversationCategory(s.categoryOverride) ? t(CATEGORY_LABELS[s.categoryOverride]) : t('Dossier personnalisé', 'Custom folder')) : undefined
  const filing = fixedFolder
    ? t(`Classement fixé : ${fixedFolder}. Automatique proposé : ${computedFolder}.`, `Fixed folder: ${fixedFolder}. Suggested automatic category: ${computedFolder}.`)
    : t(`Classement automatique : ${computedFolder}.`, `Automatic category: ${computedFolder}.`)
  const accountLabel = account ? t(`Compte ${account.letter} · ${account.label}`, `Account ${account.letter} · ${account.label}`) : ''
  const tooltip = `${s.title}\n${shortPath(s.cwd)}\n${filing}\n${accountLabel} · ${relative(s.lastActivityAt)}${s.heldElsewhere ? `\n${t('Ouverte dans une autre app', 'Open in another app')}` : ''}`

  // Organizer hover card: opens after a short intent delay, survives moving the pointer into it.
  const [card, setCard] = useState<{ pinned: boolean } | null>(null)
  const cardTimer = useRef<number | undefined>(undefined), summaryId = useId()
  const statusCard = !!group?.members?.length && !renaming
  const clearCardTimer = () => { if (cardTimer.current !== undefined) { window.clearTimeout(cardTimer.current); cardTimer.current = undefined } }
  const openCard = (delay: number) => { clearCardTimer(); cardTimer.current = window.setTimeout(() => { cardTimer.current = undefined; setCard(c => c ?? { pinned: false }) }, delay) }
  const leaveCard = () => { clearCardTimer(); cardTimer.current = window.setTimeout(() => { cardTimer.current = undefined; setCard(c => c?.pinned ? c : null) }, 220) }
  const closeCard = useCallback((focusRow: boolean) => {
    clearCardTimer(); setCard(null); group?.onStatusClose?.()
    if (focusRow) row.current?.querySelector<HTMLElement>('.row-group, .row-select')?.focus({ preventScroll: true })
  }, [group?.onStatusClose])

  useEffect(() => { if (group?.statusPinned && statusCard) { clearCardTimer(); setCard({ pinned: true }) } }, [group?.statusPinned, statusCard])
  useEffect(() => { if (!statusCard || dragging) setCard(null) }, [statusCard, dragging])
  useEffect(() => clearCardTimer, [])

  return (
    <>
      <div ref={row} data-session-id={s.id} title={tooltip} draggable={!renaming}
        className={`row${active ? ' active' : ''}${unread ? ' unread' : ''}${dragging ? ' dragging' : ''}${dropSide ? ` drop-${dropSide}` : ''}`}
        onClick={() => { if (card && !card.pinned) closeCard(false); if (!renaming && Date.now() > suppressClickUntil.current) void select(s.id) }}
        onDragStart={e => {
          if ((e.target as HTMLElement).closest('.row-more, .row-group, .row-server, input')) { e.preventDefault(); return }
          e.dataTransfer.setData(CONVERSATION_DRAG_TYPE, s.id)
          e.dataTransfer.effectAllowed = 'move'
          suppressClickUntil.current = Infinity; setDragging(true); onDragging(s.id)
        }}
        onDragEnd={finishDrag}
        onDragOver={e => {
          if (!isConversationDrag(e.dataTransfer.types, true)) { setDropSide(null); return }
          // A rejected row drop must not bubble into an accidental category move.
          e.stopPropagation()
          const next = dragging ? null : placement(e.clientY, e.currentTarget.getBoundingClientRect())
          setDropSide(next)
          e.dataTransfer.dropEffect = next ? 'move' : 'none'
          if (next) e.preventDefault()
        }}
        onDragLeave={e => { if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setDropSide(null) }}
        onDrop={e => {
          if (!isConversationDrag(e.dataTransfer.types, true)) return
          e.preventDefault(); e.stopPropagation(); setDropSide(null)
          const id = e.dataTransfer.getData(CONVERSATION_DRAG_TYPE)
          if (!id || id === s.id) return
          const next = placement(e.clientY, e.currentTarget.getBoundingClientRect(), id)
          if (next === 'inside') onGroup?.(id)
          else if (next) onReorder?.(id, next)
        }}
        onDoubleClick={() => !renaming && Date.now() > suppressClickUntil.current && void api.detach(s.id).catch(e => toast(errorText(e)))}
        onKeyDown={e => {
          if (!renaming && onNudge && e.altKey && e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && (e.target as HTMLElement).closest('.row-select')) {
            e.preventDefault(); onNudge(e.key === 'ArrowUp' ? -1 : 1); return
          }
          if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); const r = e.currentTarget.getBoundingClientRect(); onMenu(r.left, r.bottom) }
        }}
        onContextMenu={e => { e.preventDefault(); onMenu(e.clientX, e.clientY) }}>
        {renaming ? (
          <input className="rename" autoFocus defaultValue={s.title} onClick={e => e.stopPropagation()} onBlur={e => onRenamed(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') onRenamed((e.target as HTMLInputElement).value); if (e.key === 'Escape') onRenamed(null) }} />
        ) : (
          <button type="button" className="row-select" aria-current={active ? 'page' : undefined}
            aria-description={onGroup
              ? t('Déposer au centre d’une conversation pour la ranger dessous, près du bord pour réordonner. Le menu Actions permet aussi de regrouper.', 'Drop on a conversation’s center to group underneath it, near an edge to reorder. Actions also offers grouping.')
              : onNudge
                ? t('Glisser entre deux conversations pour réorganiser, ou utiliser Alt+Maj+Haut/Bas. Le menu Actions permet de changer de dossier.', 'Drag between conversations to reorder, or use Alt+Shift+Up/Down. Use Actions to change folders.')
                : t('Glisser vers une catégorie ou utiliser le menu Actions.', 'Drag to a category or use the Actions menu.')}>
            <Badge account={account} size={17} /><span className="row-title">{s.title}</span>
          </button>
        )}
        {dropSide === 'inside' && <span className="row-drop-hint" aria-hidden="true">{t('Ranger dessous', 'Group underneath')}</span>}
        <span className="row-end">
          {/* First, so that showing it on hover never moves what follows. */}
          <button type="button" className="row-more" title={t('Actions', 'Actions')} aria-label={`${t('Actions', 'Actions')} : ${s.title}`} aria-haspopup="menu"
            onClick={e => { e.stopPropagation(); const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); onMenu(r.left, r.bottom + 4) }}>⋯</button>
          <span className="row-slot row-servers"><LocalServerBadge snapshot={localServers} onOpen={port => { closeCard(false); void openLocalServer(s.id, port) }} /></span>
          <span className="row-slot row-prs"><PullRequestBadge snapshot={pullRequests} /></span>
          <span className="row-slot row-toggle">
            {group && (
              <button type="button" className="row-group" aria-expanded={group.expanded} aria-controls={group.expanded ? `organizer-group-${s.id}` : undefined}
                aria-label={t(`${group.count} conversation(s) regroupée(s) : ${group.expanded ? 'masquer' : 'afficher'}`, `${group.count} grouped conversation(s): ${group.expanded ? 'hide' : 'show'}`)}
                title={statusCard ? undefined : group.expanded ? t('Replier le groupe', 'Collapse group') : t('Déplier le groupe', 'Expand group')}
                aria-describedby={card ? summaryId : undefined}
                onMouseEnter={statusCard ? () => { if (!dragging) openCard(card ? 0 : 350) } : undefined}
                onMouseLeave={statusCard ? () => { if (!card?.pinned) leaveCard(); else clearCardTimer() } : undefined}
                onFocus={e => { let kb = false; try { kb = e.currentTarget.matches(':focus-visible') } catch { /* Older engines: no keyboard-only reveal. */ } if (statusCard && kb) openCard(0) }}
                onBlur={e => { if (card && !card.pinned && !(e.relatedTarget instanceof Node && document.querySelector('.group-status-card')?.contains(e.relatedTarget))) leaveCard() }}
                onClick={e => { e.stopPropagation(); group.onToggle() }} onDoubleClick={e => e.stopPropagation()}>
                {!group.expanded && (group.working ? <AgentActivity small /> : group.attention ? <span className="dot waiting" aria-hidden="true" /> : group.unread ? <span className="dot unread" aria-hidden="true" /> : null)}
                <span className="row-group-count">{group.count}</span>
                <IconChevronDown className="row-group-chevron" width={14} height={14} aria-hidden="true" />
              </button>
            )}
          </span>
          <span className="row-slot row-state">
            {activity.attention && !attentionSeen && <span className="dot waiting" title={t(...ACTIVITY_LABELS[activity.kind])} />}
            {busy && <AgentActivity label={t(...ACTIVITY_LABELS[activity.kind])} />}
            {activity.kind === 'queued' && <span className="row-queued" title={t('Messages reçus par Apex, en attente du moteur', 'Messages received by Apex, waiting for the engine')}>◷</span>}
            {!busy && !activity.attention && unread && <span className="dot unread" title={t('Nouvelle réponse', 'New reply')} />}
            {s.heldElsewhere && !busy && <span className="held" title={t('Ouverte dans une autre app', 'Open in another app')}>●</span>}
            {s.launchRelaunch && !busy && <span className="row-relaunch" title={t('Relancée à chaque ouverture d’Apex', 'Relaunched every time Apex opens')}>↻</span>}
          </span>
          {(s.pinned || s.pinnedInFolder) && !busy && <IconPin className="pin" width={12} height={12} />}
          <span className="row-folder">{folderName(s.cwd)}</span>
        </span>
      </div>
      {card && statusCard && row.current && (
        <GroupStatusCard organizer={s} members={group!.members!} anchor={row.current} pinned={card.pinned} summaryId={summaryId}
          onEnter={clearCardTimer} onLeave={() => { if (!card.pinned) leaveCard() }} onClose={closeCard} />
      )}
    </>
  )
})
