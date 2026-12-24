import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { ACTIVITY_LABELS, activityCounts, conversationActivity } from '../../../shared/activity'
import { categoryAttention } from '../../../shared/attention'
import { categoryGroups, conversationFolder, conversationFolderLabel, conversationFolders, isCustomFolderId, type ConversationFolder, type ConversationFolderId } from '../../../shared/categories'
import { activeFirstConversations, conversationOrderKey, folderPinnedFirst, orderedConversations, sameConversationFolder } from '../../../shared/conversationOrder'
import { conversationSearchText, matchesConversationSearch } from '../../../shared/conversationSearch'
import { canGroupConversation, coordinationDescendants, coordinationTree, organizerIsExpanded } from '../../../shared/coordination'
import { isModuleEnabled } from '../../../shared/modules'
import { RECENT_CONVERSATIONS_SHOWN } from '../../../shared/recentConversations'
import { conversationShortcut, MAX_CONVERSATION_SHORTCUTS, toggledConversationShortcut } from '../../../shared/sidebarShortcuts'
import type { SessionSummary } from '../../../shared/types'
import { useI18n } from '../i18n'
import { api, forkSession, newProjectConversation, newSession, openAccounts, openActivity, openConversations, openProjects, openSearchResult, placeConversation, placeInFolder, revealConversation, select, setCategoryCollapsed, setOrganizerExpanded, setPinnedCollapsed, setSearch, toast, toggleArchived, updateSession, useApp } from '../store'
import { groupSessions } from '../util'
import { AgentActivity } from './AgentActivity'
import { ConversationCategoryGroup } from './ConversationCategoryGroup'
import { ConversationRow } from './ConversationRow'
import { FolderBar, type FolderBarItem, type RecentConversationItem } from './FolderBar'
import { FolderEditor } from './FolderEditor'
import { IconArchive, IconCheck, IconChevron, IconClock, IconFolder, IconPin, IconPlus, IconSearch, IconSparkle, IconX } from './icons'
import { ApexChatsButton } from './lazyModules'
import { ContextMenu, type ContextAction } from './Menu'
import { submitResume } from './ResumeInterrupted'
import { SidebarAccounts } from './SidebarAccounts'
import { SidebarResizer } from './SidebarResizer'
import { SidebarTools, type QuickConversation } from './SidebarTools'
import { errorText, reducedMotion } from './ui'
import { UpdateControl } from './UpdateControl'
import { useAiConversationSearch } from './useAiConversationSearch'
import { useConversationDragScroll } from './useConversationDragScroll'
import { useConversationSearch } from './useConversationSearch'
import { useProjectOrder } from './useProjectOrder'
import './apex-chats.css'

const CATEGORY_PAGE = 15, SEARCH_PAGE = 50, NO_RECENTS: string[] = [], SEEN_ATTENTION_KEY = 'apex.sidebar.seen-attention'
/** While a folder chip scrolls the list, the chip it chose stays highlighted. */
const JUMP_SETTLE_MS = 800

type RowProps = Parameters<typeof ConversationRow>[0]
type RowGroup = NonNullable<RowProps['group']>
interface RowHandlers {
  onRenamed: RowProps['onRenamed']; onMenu: RowProps['onMenu']; canGroup: NonNullable<RowProps['canGroup']>; onGroup: NonNullable<RowProps['onGroup']>
  canReorder: NonNullable<RowProps['canReorder']>; onReorder: NonNullable<RowProps['onReorder']>; onNudge: NonNullable<RowProps['onNudge']>; onToggle: () => void
}
const sameGroup = (a: RowGroup, b: RowGroup): boolean =>
  a.count === b.count && a.expanded === b.expanded && a.working === b.working && a.attention === b.attention && a.unread === b.unread
  && a.statusPinned === b.statusPinned && a.onStatusClose === b.onStatusClose && a.onToggle === b.onToggle
  && (a.members ?? []).length === (b.members ?? []).length && (a.members ?? []).every((m, i) => m === b.members![i])

const attentionSignature = (s: SessionSummary, kind: string) => JSON.stringify([kind, s.lastSignalAt ?? 0, s.lastActivityAt ?? 0])

function loadSeenAttention(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(SEEN_ATTENTION_KEY) ?? '{}')
    return value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string')) : {}
  } catch { return {} }
}

/** The current minute, ticking only while the window is visible: relative times and day headings stay true. */
function useMinuteClock(): number {
  const [minute, setMinute] = useState(() => Math.floor(Date.now() / 60_000))
  useEffect(() => {
    const tick = () => { if (!document.hidden) setMinute(Math.floor(Date.now() / 60_000)) }
    const timer = window.setInterval(tick, 15_000)
    document.addEventListener('visibilitychange', tick)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', tick) }
  }, [])
  return minute
}

export function Sidebar({ onRecurrences }: { onRecurrences: () => void }) {
  const clock = useMinuteClock(), { t, language } = useI18n()
  const sessions = useApp(s => s.sessions), projects = useApp(s => s.projects), workspace = useApp(s => s.workspace), activeProjectId = useApp(s => s.activeProjectId)
  const projectOrder = useProjectOrder(projects)
  const accounts = useApp(s => s.accounts), activeId = useApp(s => s.activeId), statuses = useApp(s => s.statuses), unread = useApp(s => s.unread)
  const attentionErrors = useApp(s => s.attentionErrors), backgrounds = useApp(s => s.backgrounds), recovery = useApp(s => s.recovery)
  const search = useApp(s => s.search), showArchived = useApp(s => s.showArchived), organizerPrefs = useApp(s => s.prefs)
  const recentIds = useApp(s => s.recentConversations) ?? NO_RECENTS
  const { collapsedCategories: collapsed, conversationOrders: orders, customFolders } = organizerPrefs

  const folderDefinitions = useMemo(() => conversationFolders(customFolders), [customFolders])
  const folderLabel = (id: ConversationFolderId) => { const label = conversationFolderLabel(id, customFolders); return isCustomFolderId(id) ? label : t(label) }
  const activityById = useMemo(() => new Map(sessions.map(s => [s.id, conversationActivity(s, { status: statuses[s.id], background: backgrounds[s.id], error: attentionErrors[s.id] })])), [sessions, statuses, backgrounds, attentionErrors])
  const activity = useMemo(() => activityCounts([...activityById.values()]), [activityById])
  const attentionTotal = activity.waiting + activity.review + (recovery?.conversations?.length ?? 0)

  const [currentFolder, setCurrentFolder] = useState<ConversationFolderId>()
  const currentFolderRef = useRef<ConversationFolderId>(currentFolder)
  currentFolderRef.current = currentFolder
  const [menu, setMenu] = useState<{ x: number; y: number; session: SessionSummary } | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [folderEditor, setFolderEditor] = useState<{ folder?: ConversationFolder } | null>(null)
  const [folderMenu, setFolderMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const [statusFor, setStatusFor] = useState<string | null>(null), closeStatus = useCallback(() => setStatusFor(null), [])
  const [shownByCategory, setShownByCategory] = useState<Record<string, number>>({})
  const [seenAttention, setSeenAttention] = useState(loadSeenAttention), [markingSeen, setMarkingSeen] = useState(false), [searchRevision, setSearchRevision] = useState(0)
  const searchRef = useRef<HTMLInputElement>(null), dragging = useRef<string | null>(null), sessionListRef = useRef<HTMLElement>(null)
  const pendingJump = useRef<ConversationFolderId | null>(null), spyPausedUntil = useRef(0)

  useConversationDragScroll(sessionListRef, dragging)

  useEffect(() => {
    const folded = folderDefinitions.filter(({ id }) => collapsed?.[id]).flatMap(({ id }) => [conversationOrderKey(id, false), conversationOrderKey(id, true)])
    setShownByCategory(prev => { if (!folded.some(k => k in prev)) return prev; const next = { ...prev }; for (const k of folded) delete next[k]; return next })
  }, [collapsed, folderDefinitions])

  // Highlights the chip of the folder at the top of the list while scrolling.
  useEffect(() => {
    const list = sessionListRef.current
    if (!list) return
    let frame = 0
    const update = () => {
      frame = 0
      if (Date.now() < spyPausedUntil.current) return
      const top = list.getBoundingClientRect().top
      let found: ConversationFolderId | undefined
      for (const section of list.querySelectorAll<HTMLElement>('section[data-category]')) {
        const b = section.getBoundingClientRect()
        if (b.top - top <= 12 && b.bottom - top > 40) found = section.dataset.category as ConversationFolderId
      }
      if (found !== currentFolderRef.current) { currentFolderRef.current = found; setCurrentFolder(found) }
    }
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(update) }
    list.addEventListener('scroll', onScroll, { passive: true })
    return () => { list.removeEventListener('scroll', onScroll); cancelAnimationFrame(frame) }
  }, [])

  // Follow the actual rendered order, including pinned and expanded grouped conversations.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.shiftKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return
      if (document.querySelector('dialog[open], .modal-backdrop, .apex-chats[data-state="open"], [role="menu"]')) return
      const target = e.target instanceof Element ? e.target : null
      const editor = target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
      const composer = editor instanceof HTMLTextAreaElement && !!editor.closest('.composer')
      // Selecting a conversation focuses its composer. Empty composers still allow
      // arrow navigation; drafts retain normal cursor movement unless Command is held.
      if (target?.closest('.browser-pane') || (editor && !(composer && (e.metaKey || !editor.value)))) return
      if (!e.metaKey && target?.closest('button, a, [role="button"], [role="slider"]') && !target.closest('.row-select')) return
      const list = sessionListRef.current
      if (!list || !activeId) return
      const listRows = [...list.querySelectorAll<HTMLElement>('.row[data-session-id]')].filter(r => !r.closest('[inert], [hidden], [aria-hidden="true"]'))
      const idx = listRows.findIndex(r => r.dataset.sessionId === activeId)
      const next = idx >= 0 ? listRows[idx + (e.key === 'ArrowDown' ? 1 : -1)] : undefined
      if (!next?.dataset.sessionId) return
      e.preventDefault()
      if (target?.closest('.row-select')) next.querySelector<HTMLElement>('.row-select')?.focus({ preventScroll: true })
      next.scrollIntoView?.({ block: 'nearest' })
      void select(next.dataset.sessionId)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [activeId])

  const byId = useMemo(() => new Map(accounts.map(a => [a.id, a])), [accounts])
  const sessionsById = useMemo(() => new Map(sessions.map(s => [s.id, s])), [sessions])
  const parents = useMemo(() => new Map(sessions.flatMap(s => s.coordinatorId ? [[s.id, s.coordinatorId] as const] : [])), [sessions])
  const query = conversationSearchText(search)
  const contentSearch = useConversationSearch(query, showArchived, searchRevision)
  const aiSearch = useAiConversationSearch(search, showArchived, language)
  const visible = useMemo(() => sessions.filter(s => s.archived === showArchived), [sessions, showArchived])
  const searchResults = useMemo(() => query ? visible.filter(s => matchesConversationSearch(s, query) || contentSearch.hits.has(s.id)).sort((a, b) => b.lastActivityAt - a.lastActivityAt || a.id.localeCompare(b.id)) : [], [visible, query, contentSearch.hits])
  const aiMatched = useMemo(() => aiSearch.hits.flatMap(hit => { const s = sessionsById.get(hit.sessionId); return s ? [{ session: s, hit }] : [] }), [aiSearch.hits, sessionsById])
  const aiMatchedIds = useMemo(() => new Set(aiMatched.map(i => i.session.id)), [aiMatched])
  const classicResults = useMemo(() => aiMatchedIds.size ? searchResults.filter(s => !aiMatchedIds.has(s.id)) : searchResults, [searchResults, aiMatchedIds])
  const totalSearchCount = aiMatched.length + classicResults.length
  const searchKey = `search:${showArchived}:${query}`, searchLimit = shownByCategory[searchKey] ?? SEARCH_PAGE

  // Conversations grouped under an organizer take its place, category and pin in navigation.
  const tree = useMemo(() => coordinationTree(visible), [visible])
  const descendants = useMemo(() => new Map([...tree.children.keys()].map(id => [id, coordinationDescendants(tree.children, id)])), [tree])
  const prevWorkingIds = useRef<Set<string>>(new Set())
  const workingIds = useMemo(() => {
    const ids = new Set<string>()
    for (const [id, entry] of activityById) if (entry.running) ids.add(id)
    for (const [id, members] of descendants) if (members.some(m => ids.has(m.id))) ids.add(id)
    // Keep the previous Set identity when the exact set of working IDs is unchanged so groups do not re-sort 2,500+ sessions.
    const prev = prevWorkingIds.current
    if (ids.size === prev.size && [...ids].every(id => prev.has(id))) return prev
    prevWorkingIds.current = ids
    return ids
  }, [activityById, descendants])

  const matchesSelf = (s: SessionSummary) => !query || matchesConversationSearch(s, query)
  const placed = useMemo(() => {
    const ids = new Map(visible.map(s => [s.id, s]))
    return sessions.map(s => { if (!tree.nested.has(s.id)) return s; const root = ids.get(tree.root(s.id))!; return { ...s, categoryOverride: conversationFolder(root, customFolders), pinned: root.pinned } })
  }, [sessions, visible, tree, customFolders])
  const attentionSeen = (s: SessionSummary) => { const cur = activityById.get(s.id); return !!cur?.attention && seenAttention[s.id] === attentionSignature(s, cur.kind) }
  const attention = useMemo(() => Object.fromEntries(Object.entries(categoryAttention(placed, statuses, attentionErrors, showArchived, customFolders)).map(([id, items]) => [id, items.filter(item => { const s = sessionsById.get(item.id); return !s || !attentionSeen(s) })])) as ReturnType<typeof categoryAttention>, [placed, statuses, attentionErrors, showArchived, customFolders, seenAttention, activityById, sessionsById])
  const hasUnseen = useMemo(() => sessions.some(s => unread[s.id] || (activityById.get(s.id)?.attention && !attentionSeen(s))), [sessions, unread, activityById, seenAttention])

  const markAllSeen = async () => {
    if (markingSeen) return
    setMarkingSeen(true)
    const next: Record<string, string> = {}
    for (const s of sessions) { const cur = activityById.get(s.id); if (cur?.attention) next[s.id] = attentionSignature(s, cur.kind) }
    setSeenAttention(next)
    try { localStorage.setItem(SEEN_ATTENTION_KEY, JSON.stringify(next)) } catch { /* Keep the acknowledgement for this window. */ }
    const results = await Promise.allSettled(sessions.filter(s => unread[s.id]).map(s => api.setUnread(s.id, false)))
    if (results.some(r => r.status === 'rejected')) toast(t('Certaines conversations n’ont pas pu être marquées comme lues.', 'Some conversations could not be marked as read.'))
    setMarkingSeen(false)
  }

  const archivedCount = useMemo(() => sessions.filter(s => s.archived).length, [sessions])
  const groups = useMemo(() => {
    const matches = (s: SessionSummary) => matchesSelf(s) || (descendants.get(s.id) ?? []).some(matchesSelf)
    // A group moves as a unit; live work wins even when the folder has a saved manual order.
    const roots = visible.filter(s => !tree.nested.has(s.id)).map(s => descendants.has(s.id) ? { ...s, lastActivityAt: Math.max(s.lastActivityAt, ...descendants.get(s.id)!.map(c => c.lastActivityAt)) } : s)
    const working = (s: SessionSummary) => workingIds.has(s.id), grouped = categoryGroups(roots, customFolders)
    return {
      totals: new Map(grouped.categories.map(c => [c.id, c.sessions.length])),
      pinned: activeFirstConversations(orderedConversations(grouped.pinned, orders?.[conversationOrderKey('pinned', showArchived)]), working).filter(matches),
      categories: grouped.categories.filter(c => !organizerPrefs.hideEmptySystemFolders || isCustomFolderId(c.id) || c.sessions.length > 0).map(c => {
        const order = orders?.[conversationOrderKey(c.id, showArchived)], members = new Set(c.sessions.map(s => s.id))
        return { ...c, working: c.sessions.some(working), manual: order?.some(id => members.has(id)) ?? false, sessions: folderPinnedFirst(activeFirstConversations(orderedConversations(c.sessions, order), working)).filter(matches) }
      })
    }
  }, [visible, query, showArchived, language, orders, workingIds, tree, descendants, customFolders, organizerPrefs.hideEmptySystemFolders])

  const pinnedFolded = organizerPrefs.pinnedCollapsed === true
  const pinnedMembers = pinnedFolded ? groups.pinned.flatMap(s => [s, ...(descendants.get(s.id) ?? [])]) : []
  const pinnedSignals = {
    working: groups.pinned.some(s => workingIds.has(s.id)),
    attention: pinnedMembers.some(s => activityById.get(s.id)?.attention && !attentionSeen(s)),
    unread: pinnedMembers.some(s => unread[s.id])
  }

  const barItems = useMemo<FolderBarItem[]>(() => groups.categories.filter(c => isCustomFolderId(c.id) || (groups.totals.get(c.id) ?? 0) > 0)
    .map(c => ({ id: c.id, label: isCustomFolderId(c.id) ? c.name : t(c.name), count: groups.totals.get(c.id) ?? 0, working: c.working, attention: !!attention[c.id]?.length })),
    [groups, attention, language]) // eslint-disable-line react-hooks/exhaustive-deps -- t follows language

  const scrollToFolder = (id: ConversationFolderId) => {
    const list = sessionListRef.current, section = list?.querySelector<HTMLElement>(`section[data-category="${id}"]`)
    if (!list || !section) return
    const top = Math.max(0, section.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop)
    spyPausedUntil.current = Date.now() + JUMP_SETTLE_MS
    if (typeof list.scrollTo === 'function') list.scrollTo({ top, behavior: reducedMotion() ? 'auto' : 'smooth' })
    else list.scrollTop = top
  }

  // The whole list stays in place: a chip only scrolls to its folder, opening it if it was folded.
  const jumpToFolder = (id: ConversationFolderId) => {
    setCurrentFolder(id)
    if (collapsed?.[id]) void setCategoryCollapsed(id, false)
    if (workspace !== 'conversations' || query) { pendingJump.current = id; if (workspace !== 'conversations') openConversations(); if (search) setSearch(''); return }
    scrollToFolder(id)
  }
  useEffect(() => { const id = pendingJump.current; if (!id || workspace !== 'conversations' || query) return; pendingJump.current = null; requestAnimationFrame(() => scrollToFolder(id)) })

  const shortcuts = useRef({ barItems, jumpToFolder })
  shortcuts.current = { barItems, jumpToFolder }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.altKey || e.ctrlKey || e.shiftKey || e.defaultPrevented || e.isComposing) return
      const digit = /^Digit([1-9])$/.exec(e.code)?.[1], item = digit ? shortcuts.current.barItems[Number(digit) - 1] : undefined
      if (!item || document.querySelector('dialog[open], .modal-backdrop, .apex-chats[data-state="open"]')) return
      e.preventDefault(); shortcuts.current.jumpToFolder(item.id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const recentItems = useMemo<RecentConversationItem[]>(() => recentIds.flatMap(id => {
    const s = sessionsById.get(id)
    if (!s) return []
    let root = s
    for (let hops = 0; root.coordinatorId && hops < 16; hops++) { const parent = sessionsById.get(root.coordinatorId); if (!parent) break; root = parent }
    const project = projects.find(p => p.id === s.projectId)
    return [{ id, title: s.title, context: [folderLabel(conversationFolder(root, customFolders)), project?.name, s.archived ? t('Archivée', 'Archived') : undefined].filter(Boolean).join(' · ') }]
  }).slice(0, RECENT_CONVERSATIONS_SHOWN), [recentIds, sessionsById, projects, customFolders, language]) // eslint-disable-line react-hooks/exhaustive-deps -- t follows language

  const openRecent = (id: string) => void revealConversation(id, false).then(() => requestAnimationFrame(() => {
    [...sessionListRef.current?.querySelectorAll<HTMLElement>('.row[data-session-id]') ?? []].find(n => n.dataset.sessionId === id)?.scrollIntoView?.({ block: 'center' })
  }), e => toast(errorText(e)))
  const openMatch = (id: string) => { const hit = contentSearch.hits.get(id); void (hit ? openSearchResult(hit) : select(id)) }
  const organizerOpen = (id: string) => organizerIsExpanded(id, organizerPrefs, { searching: !!query, activeInside: (descendants.get(id) ?? []).some(m => m.id === activeId) })

  const buildGroup = (s: SessionSummary, expanded: boolean, onToggle: () => void): RowProps['group'] => {
    const members = descendants.get(s.id) ?? []
    if (!members.length) return undefined
    return { count: members.length, expanded, working: members.some(m => activityById.get(m.id)?.running), attention: members.some(m => activityById.get(m.id)?.attention && !attentionSeen(m)), unread: members.some(m => unread[m.id]), members, statusPinned: statusFor === s.id, onStatusClose: closeStatus, onToggle }
  }

  const quickAccess = organizerPrefs.sidebarShortcuts ?? []
  const quickConversation = (id: string): QuickConversation | undefined => {
    const s = sessionsById.get(id), current = activityById.get(id)
    if (!s || !current) return undefined
    const signal = current.attention && !attentionSeen(s) ? 'attention' : current.running ? 'running' : unread[id] ? 'unread' : undefined
    return { title: s.title, active: id === activeId, signal, state: signal === 'unread' ? t('Nouvelle réponse', 'New reply') : signal && t(...ACTIVITY_LABELS[current.kind]) }
  }
  const toggleQuickAccess = (id: string) => {
    const next = toggledConversationShortcut(quickAccess, id, target => sessionsById.has(target))
    if (next) void api.setPrefs({ sidebarShortcuts: next }).catch(e => toast(errorText(e)))
    else toast(t(`L’accès rapide garde ${MAX_CONVERSATION_SHORTCUTS} conversations au plus. Retires-en une d’abord.`, `Quick access holds ${MAX_CONVERSATION_SHORTCUTS} conversations at most. Remove one first.`))
  }

  const actions = (s: SessionSummary): ContextAction[] => {
    const active = activeId && activeId !== s.id && activeId !== s.coordinatorId ? sessions.find(c => c.id === activeId) : undefined
    const name = active ? (active.title.length > 36 ? `${active.title.slice(0, 35).trimEnd()}…` : active.title) : ''
    const runErr = (p: Promise<unknown>) => void p.catch(e => toast(errorText(e)))
    return [
      { label: t(s.pinned ? 'Désépingler' : 'Épingler'), onSelect: () => void updateSession(s.id, s.pinned ? { pinned: false } : { pinned: true, pinnedInFolder: false }) },
      // Pinned inside its folder (or its group): stays where it is, at the top, instead of the global Pinned section.
      ...(s.pinned ? [] : [{ label: s.pinnedInFolder ? t(s.coordinatorId ? 'Désépingler du groupe' : 'Désépingler du dossier', s.coordinatorId ? 'Unpin from group' : 'Unpin from folder') : t(s.coordinatorId ? 'Épingler en haut du groupe' : 'Épingler en haut du dossier', s.coordinatorId ? 'Pin to top of group' : 'Pin to top of folder'), onSelect: () => void updateSession(s.id, { pinnedInFolder: !s.pinnedInFolder }) }]),
      { label: quickAccess.includes(conversationShortcut(s.id)) ? t('Retirer de l’accès rapide', 'Remove from quick access') : t('Ajouter à l’accès rapide', 'Add to quick access'), onSelect: () => toggleQuickAccess(s.id) },
      { label: t(unread[s.id] ? 'Marquer comme lu' : 'Marquer comme non lu', unread[s.id] ? 'Mark as read' : 'Mark as unread'), onSelect: () => runErr(api.setUnread(s.id, !unread[s.id])) },
      { label: t('Renommer'), onSelect: () => setRenaming(s.id) },
      { label: `${s.launchRelaunch ? '✓ ' : ''}${t('Relancer à chaque ouverture d’Apex', 'Relaunch every time Apex opens')}`, onSelect: () => runErr(api.setLaunchRelaunch(s.id, !s.launchRelaunch).then(() => toast(s.launchRelaunch ? t('Relance automatique désactivée.', 'Automatic relaunch turned off.') : t('Apex relancera cette conversation à chaque ouverture.', 'Apex will relaunch this conversation every time it opens.')))) },
      ...(s.googleResume && s.hasTranscript && !s.archived && ['idle', 'error'].includes(statuses[s.id] ?? s.status) ? [{ label: t('Reprendre ce fil Google', 'Resume this Google chat'), manualOnly: true, onSelect: () => runErr(submitResume(t, s.id, true)) }] : []),
      { label: t('Copier le lien de la conversation', 'Copy conversation link'), onSelect: () => runErr(api.copyConversationLink(s.id)) },
      ...(descendants.has(s.id) ? [{ label: t('Voir l’état du groupe', 'Show group status'), onSelect: () => setStatusFor(s.id) }, { label: organizerOpen(s.id) ? t('Replier le groupe', 'Collapse group') : t('Déplier le groupe', 'Expand group'), onSelect: () => void setOrganizerExpanded(s.id, !organizerOpen(s.id)) }] : []),
      ...projects.map(p => ({ label: `${s.projectId === p.id ? '✓ ' : ''}${t('Projet', 'Project')} : ${p.name}`, onSelect: () => runErr(api.attachProject(s.id, p.id)) })),
      ...(s.projectId ? [{ label: t('Retirer du projet', 'Remove from project'), onSelect: () => runErr(api.attachProject(s.id, null)) }] : []),
      ...(s.coordinatorId ? [{ label: t('Sortir du groupe', 'Move out of the group'), onSelect: () => void placeConversation(s.id, null) }] : []),
      ...(active && canGroupConversation(s, active, parents) ? [{ label: t(`Ranger sous « ${name} »`, `Group under “${name}”`), onSelect: () => void placeConversation(s.id, active.id) }] : []),
      ...folderDefinitions.map(({ id: category, name: fname }) => ({ label: `${s.categoryOverride === category ? '✓ ' : ''}${t('Classer dans', 'Move to')} ${isCustomFolderId(category) ? fname : t(fname)}`, onSelect: () => void placeInFolder(s.id, category) })),
      { label: t('Rétablir le classement automatique', 'Reset to automatic category'), onSelect: () => void updateSession(s.id, { categoryOverride: null }) },
      { label: t(s.archived ? 'Désarchiver' : 'Archiver'), onSelect: () => void updateSession(s.id, { archived: !s.archived }) },
      { label: t('Créer une copie'), onSelect: () => void forkSession(s.id) },
      { label: t('Ouvrir dans une nouvelle fenêtre'), onSelect: () => runErr(api.detach(s.id)) },
      { label: t('Afficher le dossier dans le Finder'), onSelect: () => runErr(api.reveal(s.cwd)) },
      { label: t('Supprimer d’Apex'), danger: true, onSelect: () => runErr(api.removeSession(s.id)) }
    ]
  }

  // Rows get the same callbacks and group object while their data is unchanged, so memo(ConversationRow) skips them.
  // Each callback runs that row's handler from the last committed render.
  const committedRows = useRef(new Map<string, Partial<RowHandlers>>()), stableRows = useRef(new Map<string, { handlers: RowHandlers; group?: RowGroup }>())
  const renderedRows = new Map<string, Partial<RowHandlers>>()
  useLayoutEffect(() => { committedRows.current = renderedRows; for (const id of stableRows.current.keys()) if (!renderedRows.has(id)) stableRows.current.delete(id) })
  const stableRow = (id: string) => {
    let entry = stableRows.current.get(id)
    if (!entry) {
      const live = () => committedRows.current.get(id)
      entry = { handlers: { onRenamed: title => live()?.onRenamed?.(title), onMenu: (x, y) => live()?.onMenu?.(x, y), canGroup: src => live()?.canGroup?.(src) ?? false, onGroup: src => live()?.onGroup?.(src), canReorder: src => live()?.canReorder?.(src) ?? false, onReorder: (src, p) => live()?.onReorder?.(src, p), onNudge: dir => live()?.onNudge?.(dir), onToggle: () => live()?.onToggle?.() } }
      stableRows.current.set(id, entry)
    }
    return entry
  }
  const onDragging = useCallback((id: string | null) => { dragging.current = id }, [])
  const canDropSession = (id?: string) => !!dragging.current && (!id || id === dragging.current) && sessions.some(s => s.id === dragging.current)

  const row = (s: SessionSummary, peers: SessionSummary[] | undefined, group: RowProps['group']) => {
    renderedRows.set(s.id, {
      onRenamed: title => { setRenaming(null); if (title !== null && title.trim() && title !== s.title) void updateSession(s.id, { title }) },
      onMenu: (x, y) => { setFolderMenu(null); setMenu({ x, y, session: s }) },
      canGroup: id => !!dragging.current && (!id || id === dragging.current) && canGroupConversation(sessionsById.get(dragging.current), s, parents),
      onGroup: id => { dragging.current = null; void placeConversation(id, s.id) },
      canReorder: peers ? id => !!dragging.current && (!id || id === dragging.current) && !tree.nested.has(dragging.current) && workingIds.has(dragging.current) === workingIds.has(s.id) && sameConversationFolder(sessions.find(src => src.id === dragging.current), s, customFolders) : undefined,
      onReorder: peers ? (id, placement) => { dragging.current = null; void api.moveConversation(id, s.id, placement).catch(e => toast(errorText(e))) } : undefined,
      onNudge: peers ? dir => { const target = peers[peers.findIndex(p => p.id === s.id) + dir]; if (target) void api.moveConversation(s.id, target.id, dir < 0 ? 'before' : 'after').catch(e => toast(errorText(e))) } : undefined,
      onToggle: group?.onToggle
    })
    const stable = stableRow(s.id), h = stable.handlers, next = group && { ...group, onToggle: h.onToggle }
    stable.group = next && stable.group && sameGroup(stable.group, next) ? stable.group : next
    const rowClock = clock * 60_000 - s.lastActivityAt < 3_600_000 ? clock : 0
    return <ConversationRow key={s.id} s={s} account={s.accountId ? byId.get(s.accountId) : undefined} active={s.id === activeId} status={statuses[s.id] ?? s.status} unread={!!unread[s.id]} error={attentionErrors[s.id]} background={backgrounds[s.id]} group={stable.group} attentionSeen={attentionSeen(s)} renaming={renaming === s.id} clock={rowClock} onRenamed={h.onRenamed} onMenu={h.onMenu} onDragging={onDragging} canGroup={h.canGroup} onGroup={h.onGroup} canReorder={peers ? h.canReorder : undefined} onReorder={peers ? h.onReorder : undefined} onNudge={peers ? h.onNudge : undefined} />
  }

  const rows = (list: SessionSummary[], peers?: SessionSummary[]): ReactElement[] => list.flatMap(s => {
    const membersInOrder = tree.children.get(s.id) ?? [], groupOrder = orders?.[conversationOrderKey(`group:${s.id}`, showArchived)]
    const children = folderPinnedFirst(groupOrder ? orderedConversations(membersInOrder, groupOrder) : membersInOrder).filter(child => !query || matchesSelf(s) || [child, ...(descendants.get(child.id) ?? [])].some(matchesSelf))
    const open = !!children.length && organizerOpen(s.id)
    return [row(s, peers, buildGroup(s, open, () => void setOrganizerExpanded(s.id, !open))), ...(open ? [<div key={`group:${s.id}`} id={`organizer-group-${s.id}`} className="organizer-children" role="group" aria-label={`${t('Conversations rangées sous', 'Conversations grouped under')} ${s.title}`}>{rows(children)}</div>] : [])]
  })

  const renderSearchResult = (s: SessionSummary, aiReason?: string) => {
    const parent = s.coordinatorId ? sessionsById.get(s.coordinatorId) : undefined, project = projects.find(p => p.id === s.projectId)
    const context = [project?.name, parent ? t(`Sous ${parent.title}`, `Under ${parent.title}`) : undefined, aiReason !== undefined && s.archived && !showArchived ? t('Archivée', 'Archived') : undefined].filter(Boolean).join(' · ')
    const group = buildGroup(s, false, () => { openConversations(); setSearch(''); void setOrganizerExpanded(s.id, true) })
    const hit = contentSearch.hits.get(s.id)
    return (
      <div className={`sidebar-search-result${aiReason !== undefined ? ' sidebar-search-result-ai' : ''}`} key={aiReason !== undefined ? `ai:${s.id}` : s.id}>
        {row(s, undefined, group)}
        {context && <div className="sidebar-search-context" title={context}>{context}</div>}
        {aiReason ? <button type="button" className="sidebar-search-snippet ai-reason" aria-label={t('Ouvrir la conversation trouvée par l’IA', 'Open AI match')} onClick={() => openMatch(s.id)}><IconSparkle width={10} height={10} aria-hidden="true" /><span>{aiReason}</span></button>
          : aiReason === undefined && hit ? <button type="button" className="sidebar-search-snippet" aria-label={t('Ouvrir le message trouvé', 'Open matching message')} onClick={() => void openSearchResult(hit)}><span>{hit.kind === 'user' ? t('Toi', 'You') : t('Réponse', 'Answer')}</span> {hit.snippet}</button> : null}
      </div>
    )
  }

  return (
    <aside className="sidebar">
      <div className="sidebar-top drag"><div className="traffic-space" />{isModuleEnabled(organizerPrefs, 'apexChats') && <ApexChatsButton />}</div>
      <div className="sidebar-actions">
        <div className="search sidebar-search" role="search" aria-label={t('Recherche de conversations', 'Conversation search')}>
          <IconSearch width={14} height={14} aria-hidden="true" />
          <input ref={searchRef} id="sidebar-search" type="search" aria-label={t('Rechercher une conversation', 'Search conversations')} aria-keyshortcuts="Meta+K" value={search} placeholder={t('Rechercher une conversation…', 'Search conversations…')} autoComplete="off" spellCheck={false} maxLength={300} onChange={e => setSearch(e.target.value)} onKeyDown={e => {
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); aiSearch.cancel(); setSearch('') }
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && query) {
              e.preventDefault()
              if (e.shiftKey && aiSearch.available) { aiSearch.run(); return }
              if (aiSearch.done && aiMatched[0]) openMatch(aiMatched[0].session.id)
              else if (searchResults[0]) openMatch(searchResults[0].id)
              else if (aiSearch.available) aiSearch.run()
            }
          }} />
          {query && aiSearch.available && <button type="button" className={`sidebar-search-ai-trigger${aiSearch.loading ? ' loading' : ''}`} aria-label={aiSearch.loading ? t('Annuler la recherche IA', 'Cancel AI search') : t('Rechercher avec l’IA', 'Search with AI')} title={aiSearch.loading ? t('Annuler la recherche IA', 'Cancel AI search') : t('Rechercher avec l’IA (Maj+Entrée)', 'Search with AI (Shift+Enter)')} onClick={() => aiSearch.loading ? aiSearch.cancel() : aiSearch.run()}><IconSparkle width={11} height={11} aria-hidden="true" /><span>{t('⇧↵ IA', '⇧↵ AI')}</span></button>}
          {search ? <button type="button" className="sidebar-search-clear" aria-label={t('Effacer la recherche', 'Clear search')} onClick={() => { aiSearch.cancel(); setSearch(''); searchRef.current?.focus() }}><IconX width={12} height={12} aria-hidden="true" /></button> : <kbd aria-hidden="true">⌘K</kbd>}
        </div>
        <button type="button" className="new-session" onClick={() => newSession()} aria-keyshortcuts="Meta+N" aria-label={t('Nouvelle conversation')} title={`${t('Nouvelle conversation')} (⌘N)`}><IconPlus aria-hidden="true" /></button>
        <SidebarTools onSchedule={onRecurrences} conversation={quickConversation} onConversationMenu={(id, x, y) => { const s = sessionsById.get(id); if (s) { setFolderMenu(null); setMenu({ x, y, session: s }) } }}>{close => <>
          <button type="button" className="sidebar-tool new-folder" onClick={() => { close(); setFolderEditor({}) }}><IconFolder aria-hidden="true" /><span>{t('Nouveau dossier', 'New folder')}</span></button>
          <button type="button" className="sidebar-tool" data-jarvis-action="mark-all-seen" disabled={markingSeen || !hasUnseen} onClick={() => { close(); void markAllSeen() }}><IconCheck aria-hidden="true" /><span>{markingSeen ? t('Mise à jour…', 'Updating…') : t('Tout marquer comme vu', 'Mark all as seen')}</span></button>
        </>}</SidebarTools>
        {folderEditor && <FolderEditor key={folderEditor.folder?.id ?? 'new'} folder={folderEditor.folder} onCancel={() => setFolderEditor(null)} onSaved={folder => { setFolderEditor(null); setSearch(''); openConversations(); requestAnimationFrame(() => document.getElementById(`category-heading-${folder.id}`)?.scrollIntoView?.({ block: 'nearest' })) }} />}
      </div>

      <div className="sidebar-navigation">
        <div className="sidebar-workspaces" role="group" aria-label={t('Espace de travail', 'Workspace')}>
          <button type="button" className="workspace-navigation" aria-pressed={workspace === 'conversations'} onClick={openConversations}>{t('Conversations', 'Conversations')}</button>
          <button type="button" className="workspace-navigation" aria-pressed={workspace === 'projects'} onClick={() => openProjects()}>{t('Projets', 'Projects')}</button>
        </div>
        <button type="button" className="activity-navigation" onClick={() => openActivity(true)} aria-label={`${t('Activité', 'Activity')} · ${activity.running} ${t('en cours', 'running')} · ${attentionTotal} ${t('à vérifier', 'to review')}`} title={t('Voir l’activité des conversations', 'View conversation activity')}>
          {activity.running > 0 ? <AgentActivity small /> : <IconClock width={14} height={14} aria-hidden="true" />}
          <span className="activity-nav-label">{t('Activité', 'Activity')}</span>
          {activity.running > 0 && <span className="activity-nav-count">{activity.running}</span>}
          {attentionTotal > 0 && <span className="activity-nav-attention" aria-hidden="true">{attentionTotal}</span>}
        </button>
      </div>
      {workspace === 'conversations' && <FolderBar items={barItems} current={query ? undefined : currentFolder} recent={recentItems} onJump={jumpToFolder} onOpenRecent={openRecent} canDrop={canDropSession} onDrop={(id, target) => { dragging.current = null; void placeInFolder(id, target) }} />}

      <nav className="session-list" ref={sessionListRef}>
        {query ? (
          <section className="sidebar-search-results" aria-label={t('Résultats de recherche', 'Search results')}>
            <div className="sidebar-search-summary" role="status"><span>{totalSearchCount} {t('conversation(s)', 'conversation(s)')}</span><span>{showArchived ? t('Archivées', 'Archived') : t('Actives', 'Active')}</span></div>
            {aiSearch.loading && <div className="sidebar-search-ai-banner" role="status"><span className="sidebar-search-ai-banner-label"><IconSparkle width={12} height={12} aria-hidden="true" /><span>{t('Recherche IA…', 'Searching with AI…')}</span></span><button type="button" onClick={aiSearch.cancel}>{t('Annuler', 'Cancel')}</button></div>}
            {aiSearch.error && <p className="sidebar-search-status sidebar-search-ai-error" role="alert">{aiSearch.error} <button type="button" onClick={() => aiSearch.run()}>{t('Réessayer', 'Retry')}</button></p>}
            {aiSearch.done && !!aiMatched.length && (
              <div className="sidebar-search-ai-section" aria-label={t('Résultats IA', 'AI matches')}>
                <div className="sidebar-search-ai-heading"><span><IconSparkle width={11} height={11} aria-hidden="true" />{t('Résultats IA', 'AI matches')} ({aiMatched.length})</span><button type="button" onClick={() => aiSearch.run()} title={t('Relancer la recherche IA', 'Rerun AI search')}>{t('Relancer', 'Rerun')}</button></div>
                {aiMatched.map(({ session, hit }) => renderSearchResult(session, hit.reason ?? ''))}
              </div>
            )}
            {aiSearch.done && !aiMatched.length && <p className="sidebar-search-status" role="status">{t('L’IA n’a trouvé aucune conversation correspondante.', 'AI found no matching conversations.')} <button type="button" onClick={() => aiSearch.run()}>{t('Réessayer', 'Retry')}</button></p>}
            {!!aiMatched.length && !!classicResults.length && <div className="sidebar-search-divider">{t('Autres résultats', 'Other results')}</div>}
            {contentSearch.loading && <p className="sidebar-search-status" role="status">{t('Recherche dans les messages…', 'Searching messages…')} {contentSearch.total ? `${contentSearch.checked}/${contentSearch.total}` : ''}</p>}
            {contentSearch.limited && <p className="sidebar-search-status">{t('Certains très longs historiques sont partiels. Affine la recherche si besoin.', 'Some very long histories are partial. Refine the search if needed.')}</p>}
            {contentSearch.error && <p className="sidebar-search-status" role="alert">{contentSearch.error} <button type="button" onClick={() => setSearchRevision(v => v + 1)}>{t('Réessayer', 'Retry')}</button></p>}
            {classicResults.slice(0, searchLimit).map(s => renderSearchResult(s))}
            {classicResults.length > searchLimit && <button type="button" className="show-more" onClick={() => setShownByCategory(prev => ({ ...prev, [searchKey]: searchLimit + SEARCH_PAGE }))}>{t('Afficher plus de résultats', 'Show more results')}</button>}
            {totalSearchCount > 0 && !aiSearch.done && !aiSearch.loading && aiSearch.available && <p className="sidebar-search-status sidebar-search-ai-hint">{t('Maj+Entrée pour chercher par sens avec l’IA', 'Press ⇧↵ to search semantically with AI')}</p>}
            {!totalSearchCount && !contentSearch.loading && !aiSearch.loading && !aiSearch.done && !aiSearch.error && <><p className="empty-list">{t('Aucun résultat', 'No results')}</p>{aiSearch.available && <button type="button" className="sidebar-search-ai-cta" onClick={() => aiSearch.run()}><IconSparkle width={12} height={12} aria-hidden="true" /><span>{t('Chercher avec l’IA (Entrée)', 'Search with AI (Enter)')}</span></button>}</>}
          </section>
        ) : workspace === 'projects' ? (
          <>
            <button type="button" className="btn small projects-new-button" onClick={() => openProjects(null)}><IconPlus width={12} height={12} />{t('Nouveau projet', 'New project')}</button>
            {projects.filter(p => !search || p.name.toLowerCase().includes(search.toLowerCase()) || sessions.some(s => s.projectId === p.id && s.title.toLowerCase().includes(search.toLowerCase()))).map(project => {
              const included = sessions.filter(s => s.projectId === project.id && s.archived === showArchived && (!search || project.name.toLowerCase().includes(search.toLowerCase()) || s.title.toLowerCase().includes(search.toLowerCase())))
              // A member already shown under an organizer of the same project is not repeated at top level.
              const memberIds = new Set(included.map(s => s.id))
              const members = activeFirstConversations(orderedConversations(included.filter(s => !tree.nested.has(s.id) || !memberIds.has(tree.root(s.id))).map(s => ({ ...s, lastActivityAt: Math.max(s.lastActivityAt, ...(descendants.get(s.id) ?? []).map(c => c.lastActivityAt)) })), undefined), s => workingIds.has(s.id))
              const limit = shownByCategory[project.id] ?? CATEGORY_PAGE, order = projectOrder(project)
              return (
                <section key={project.id}>
                  <div {...order.heading}><button type="button" aria-current={activeProjectId === project.id ? 'page' : undefined} aria-keyshortcuts={projects.length > 1 ? 'Alt+ArrowUp Alt+ArrowDown' : undefined} onKeyDown={order.onKeyDown} onClick={() => openProjects(project.id)}><IconFolder width={14} height={14} /><span>{project.name}</span></button><button type="button" className="icon-button" title={`${t('Nouvelle conversation dans', 'New conversation in')} ${project.name}`} onClick={() => newProjectConversation(project.id)}><IconPlus width={14} height={14} /></button></div>
                  {activeProjectId === project.id && <div className="project-nav-conversations">{rows(members.slice(0, search ? members.length : limit))}{members.length > limit && !search && <button type="button" className="show-more" onClick={() => setShownByCategory(prev => ({ ...prev, [project.id]: limit + CATEGORY_PAGE }))}>{t('Afficher 15 de plus', 'Show 15 more')}</button>}{!members.length && <p className="category-empty">{t('Aucune conversation', 'No conversations')}</p>}</div>}
                </section>
              )
            })}
            {!projects.length && <p className="empty-list">{t('Crée un projet pour partager le contexte entre plusieurs conversations.', 'Create a project to share context across conversations.')}</p>}
          </>
        ) : (
          <>
            {showArchived && <div className="list-banner">{t('Conversations archivées')}</div>}
            {!!groups.pinned.length && (
              <section className="group pinned-group">
                <h3><button type="button" className="pinned-toggle" aria-expanded={!pinnedFolded} title={pinnedFolded ? t('Déplier les épinglées', 'Show pinned conversations') : t('Replier les épinglées', 'Fold pinned conversations')} onClick={() => void setPinnedCollapsed(!pinnedFolded)}>
                  <IconChevron className="category-chevron" aria-hidden="true" /><IconPin width={12} height={12} aria-hidden="true" /><span>{t('Conversations épinglées', 'Pinned conversations')}</span><span className="pinned-count">{groups.pinned.length}</span>
                  {pinnedFolded && pinnedSignals.working && <AgentActivity small label={t('Travail en cours dans les épinglées', 'Work in progress in pinned conversations')} />}
                  {pinnedFolded && pinnedSignals.attention && <span className="category-attention" role="img" aria-label={t('Attention requise', 'Attention needed')} title={t('Attention requise', 'Attention needed')} />}
                  {pinnedFolded && !pinnedSignals.attention && pinnedSignals.unread && <span className="dot unread" role="img" aria-label={t('Nouvelle réponse', 'New reply')} title={t('Nouvelle réponse', 'New reply')} />}
                </button></h3>
                {!pinnedFolded && <div className="pinned-rows">{rows(groups.pinned)}</div>}
              </section>
            )}
            {groups.categories.map(category => {
              const key = conversationOrderKey(category.id, showArchived), limit = shownByCategory[key] ?? CATEGORY_PAGE
              const shown = search.trim() ? category.sessions : category.sessions.slice(0, limit)
              const pinnedHere = shown.filter(s => s.pinnedInFolder), unpinned = shown.filter(s => !s.pinnedInFolder)
              const working = unpinned.filter(s => workingIds.has(s.id)), resting = unpinned.filter(s => !workingIds.has(s.id))
              // Keep one flat keyed row list: promotion/completion moves existing DOM nodes, not remounts.
              const conversationRows = [
                ...(pinnedHere.length ? [<h4 key="time:pinned" className="category-time-heading"><IconPin width={10} height={10} aria-hidden="true" /> {t('Épinglées', 'Pinned')}</h4>, ...rows(pinnedHere, pinnedHere)] : []),
                ...(working.length ? [<h4 key="time:working" className="category-time-heading">{t('En cours', 'In progress')}</h4>, ...rows(working, working)] : []),
                ...(category.manual ? rows(resting, resting) : groupSessions(resting).flatMap(g => [<h4 key={`time:${g.key}`} className="category-time-heading">{g.label}</h4>, ...rows(g.sessions, resting)]))
              ]
              return (
                <ConversationCategoryGroup key={category.id} category={category.id} label={isCustomFolderId(category.id) ? category.name : t(category.name)} count={category.sessions.length}
                  onMenu={isCustomFolderId(category.id) ? (x, y) => { setMenu(null); setFolderMenu({ id: category.id, x, y }) } : undefined}
                  working={category.working} attention={attention[category.id]} collapsed={collapsed?.[category.id]} search={search} manualOrder={category.manual}
                  onResetOrder={() => void api.resetConversationOrder(category.id, showArchived).catch(e => toast(errorText(e)))}
                  onNew={() => { newSession(category.id); if (collapsed?.[category.id]) void setCategoryCollapsed(category.id, false) }}
                  onToggle={() => void setCategoryCollapsed(category.id, !collapsed?.[category.id])}
                  canDrop={canDropSession} onDrop={id => { dragging.current = null; void placeInFolder(id, category.id) }}>
                  {conversationRows}
                  {!search.trim() && category.sessions.length > limit && <button type="button" className="show-more" aria-label={`${t('Afficher plus dans', 'Show more in')} ${folderLabel(category.id)}`} onClick={() => setShownByCategory(prev => ({ ...prev, [key]: limit + CATEGORY_PAGE }))}>{language === 'en' ? `Show ${Math.min(CATEGORY_PAGE, category.sessions.length - limit)} more` : `Afficher ${Math.min(CATEGORY_PAGE, category.sessions.length - limit)} de plus`}</button>}
                </ConversationCategoryGroup>
              )
            })}
            {!groups.pinned.length && !groups.categories.some(g => g.sessions.length) && <div className="empty-list">{t(search ? 'Aucun résultat' : showArchived ? 'Rien d’archivé' : 'Aucune conversation')}</div>}
          </>
        )}
      </nav>

      <div className="sidebar-footer">
        <div className="sidebar-footer-actions">
          <button type="button" className="archived-toggle" onClick={() => toggleArchived()}><IconArchive width={14} height={14} /><span>{showArchived ? t('Retour aux conversations') : `${t('Archivées')} (${archivedCount})`}</span></button>
          <button type="button" className="archived-toggle settings-button" onClick={() => openAccounts(true)}><span aria-hidden="true">⚙</span><span>{t('Réglages')}</span></button>
        </div>
        <SidebarAccounts /><UpdateControl />
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} actions={actions(menu.session)} onClose={() => setMenu(null)} />}
      {folderMenu && <ContextMenu x={folderMenu.x} y={folderMenu.y} onClose={() => setFolderMenu(null)} actions={[
        { label: t('Renommer le dossier', 'Rename folder'), onSelect: () => { const f = customFolders?.find(item => item.id === folderMenu.id); if (f) setFolderEditor({ folder: f }) } },
        { label: t('Supprimer le dossier', 'Delete folder'), danger: true, onSelect: () => void api.removeFolder(folderMenu.id).catch(e => toast(errorText(e))) }
      ]} />}
      <SidebarResizer />
    </aside>
  )
}
