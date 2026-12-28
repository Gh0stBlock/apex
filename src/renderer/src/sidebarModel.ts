/**
 * What the sidebar shows, in two parts: where each conversation stands (folder, group, order), and what it signals
 * (status, new reply, attention). A signal on a few conversations works out those few again, never the place of the others.
 */
import { activityCounts, conversationActivity, type ConversationActivity } from '../../shared/activity'
import { categoryAttention } from '../../shared/attention'
import { categoryGroups, conversationFolder, isCustomFolderId, type ConversationFolder } from '../../shared/categories'
import { activeFirstConversations, conversationOrderKey, folderPinnedFirst, orderedConversations, type ConversationOrders } from '../../shared/conversationOrder'
import { coordinationDescendants, coordinationTree } from '../../shared/coordination'
import type { BackgroundWorkState, SessionStatus, SessionSummary } from '../../shared/types'

/** Everything a place depends on. `Placed` has nothing else, so a place that reads another field does not compile. */
const PLACE_FIELDS = ['id', 'title', 'cwd', 'projectId', 'coordinatorId', 'categoryOverride', 'pinned', 'pinnedInFolder', 'archived', 'lastActivityAt', 'createdAt'] as const satisfies readonly (keyof SessionSummary)[]
export type Placed = Pick<SessionSummary, (typeof PLACE_FIELDS)[number]>

export interface Places { sessions: readonly SessionSummary[]; list: readonly Placed[]; index: ReadonlyMap<string, number> }
/** `list` and `index` stay the same objects until a conversation is added, removed or placed differently. */
export function places(previous: Places | undefined, sessions: readonly SessionSummary[]): Places {
  if (previous?.sessions === sessions) return previous
  const kept = previous?.sessions.length === sessions.length && sessions.every((s, i) => { const before = previous.sessions[i]; return s === before || PLACE_FIELDS.every(field => s[field] === before[field]) })
  return previous && kept ? { ...previous, sessions } : { sessions, list: sessions, index: new Map(sessions.map((s, i) => [s.id, i])) }
}

const groupCopies = new WeakMap<SessionSummary, SessionSummary>()
/** The conversation as it is now, for a place worked out earlier. An organizer keeps the activity date of its group. */
export function current({ sessions, index }: Places, placed: Placed): SessionSummary {
  const now = sessions[index.get(placed.id)!]
  if (now.lastActivityAt === placed.lastActivityAt) return now
  let copy = groupCopies.get(now)
  if (copy?.lastActivityAt !== placed.lastActivityAt) groupCopies.set(now, copy = { ...now, lastActivityAt: placed.lastActivityAt })
  return copy
}

export interface Signals { statuses: Record<string, SessionStatus>; backgrounds: Record<string, BackgroundWorkState>; errors: Record<string, boolean> }
export interface Activities extends Signals {
  sessions: readonly SessionSummary[]; all: readonly ConversationActivity[]; counts: ReturnType<typeof activityCounts>
  running: ReadonlySet<string>
  /** The conversations that can need attention, in list order. */
  flagged: readonly SessionSummary[]
}
/** `running` and `flagged` stay the same objects while they hold the same conversations. */
export function activities(previous: Activities | undefined, sessions: readonly SessionSummary[], { statuses, backgrounds, errors }: Signals): Activities {
  if (previous && previous.sessions === sessions && previous.statuses === statuses && previous.backgrounds === backgrounds && previous.errors === errors) return previous
  let changed = previous?.sessions.length !== sessions.length
  const all = sessions.map((s, i) => {
    if (previous && previous.sessions[i] === s && previous.statuses[s.id] === statuses[s.id] && previous.backgrounds[s.id] === backgrounds[s.id] && previous.errors[s.id] === errors[s.id]) return previous.all[i]
    changed = true
    return conversationActivity(s, { status: statuses[s.id], background: backgrounds[s.id], error: errors[s.id] })
  })
  if (previous && !changed) return { ...previous, sessions, statuses, backgrounds, errors }
  const running = new Set(sessions.filter((_, i) => all[i].running).map(s => s.id))
  // `categoryAttention` reads the background saved in the summary, which can be older than the live one.
  const flagged = sessions.filter((s, i) => all[i].attention || (backgrounds[s.id] && s.background?.unconfirmed))
  return {
    sessions, statuses, backgrounds, errors, all, counts: activityCounts([...all]),
    running: previous && running.size === previous.running.size && [...running].every(id => previous.running.has(id)) ? previous.running : running,
    flagged: previous && flagged.length === previous.flagged.length && flagged.every((s, i) => s === previous.flagged[i]) ? previous.flagged : flagged
  }
}

/** Conversations grouped under an organizer take its place, category and pin in navigation. */
export function groupTree(list: readonly Placed[], archived: boolean) {
  const visible = list.filter(s => s.archived === archived), tree = coordinationTree(visible)
  return { visible, tree, descendants: new Map([...tree.children.keys()].map(id => [id, coordinationDescendants(tree.children, id)])) }
}
type GroupTree = ReturnType<typeof groupTree>

/** Conversations at work, and the organizers of one. */
export function workingConversations(running: ReadonlySet<string>, descendants: GroupTree['descendants']): ReadonlySet<string> {
  const ids = new Set(running)
  for (const [id, members] of descendants) if (members.some(m => ids.has(m.id))) ids.add(id)
  return ids
}

export interface GroupOptions { archived: boolean; folders?: readonly ConversationFolder[]; orders?: ConversationOrders; hideEmpty?: boolean }
/** Every folder in its own order, before live work moves up. A group moves as a unit. */
export function restingGroups({ visible, tree, descendants }: GroupTree, { archived, folders, orders, hideEmpty }: GroupOptions) {
  const roots = visible.filter(s => !tree.nested.has(s.id)).map(s => descendants.has(s.id) ? { ...s, lastActivityAt: Math.max(s.lastActivityAt, ...descendants.get(s.id)!.map(c => c.lastActivityAt)) } : s)
  const grouped = categoryGroups(roots, folders)
  return {
    totals: new Map(grouped.categories.map(c => [c.id, c.sessions.length])),
    pinned: orderedConversations(grouped.pinned, orders?.[conversationOrderKey('pinned', archived)]),
    categories: grouped.categories.filter(c => !hideEmpty || isCustomFolderId(c.id) || c.sessions.length > 0).map(c => {
      const order = orders?.[conversationOrderKey(c.id, archived)], members = new Set(c.sessions.map(s => s.id))
      return { ...c, manual: order?.some(id => members.has(id)) ?? false, sessions: orderedConversations(c.sessions, order) }
    })
  }
}

/** Live work wins even when the folder has a saved manual order. */
export function liveGroups({ totals, pinned, categories }: ReturnType<typeof restingGroups>, workingIds: ReadonlySet<string>) {
  const working = (s: Placed) => workingIds.has(s.id)
  return {
    totals, pinned: activeFirstConversations(pinned, working),
    categories: categories.map(c => ({ ...c, working: c.sessions.some(working), sessions: folderPinnedFirst(activeFirstConversations(c.sessions, working)) }))
  }
}

/** What needs attention in each folder, before what was already seen is taken out. */
export function folderAttention({ flagged, statuses, errors }: Activities, { list, index }: Places, { tree }: GroupTree, { archived, folders }: GroupOptions) {
  return categoryAttention(flagged.map(s => {
    if (!tree.nested.has(s.id)) return s
    const root = list[index.get(tree.root(s.id))!]
    return { ...s, categoryOverride: conversationFolder(root, folders), pinned: root.pinned }
  }), statuses, errors, archived, folders)
}
