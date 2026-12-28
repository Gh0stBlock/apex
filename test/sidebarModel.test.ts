import { expect, it } from 'vitest'
import { activityCounts, conversationActivity } from '../src/shared/activity'
import { categoryAttention } from '../src/shared/attention'
import { categoryGroups, conversationFolder, isCustomFolderId, type ConversationFolder } from '../src/shared/categories'
import { activeFirstConversations, conversationOrderKey, folderPinnedFirst, orderedConversations, type ConversationOrders } from '../src/shared/conversationOrder'
import { coordinationDescendants, coordinationTree } from '../src/shared/coordination'
import type { BackgroundWorkState, SessionStatus, SessionSummary } from '../src/shared/types'
import { activities, current, folderAttention, groupTree, liveGroups, places, restingGroups, workingConversations, type Activities, type Places } from '../src/renderer/src/sidebarModel'

interface State {
  sessions: SessionSummary[]; statuses: Record<string, SessionStatus>; backgrounds: Record<string, BackgroundWorkState>; errors: Record<string, boolean>
  archived: boolean; folders: ConversationFolder[]; orders: ConversationOrders; hideEmpty: boolean
}

/** The calculations of Sidebar.tsx in 0.5.179, copied as they were: everything from scratch at each change. */
function reference({ sessions, statuses, backgrounds, errors, archived, folders, orders, hideEmpty }: State) {
  const activityById = new Map(sessions.map(s => [s.id, conversationActivity(s, { status: statuses[s.id], background: backgrounds[s.id], error: errors[s.id] })]))
  const visible = sessions.filter(s => s.archived === archived)
  const tree = coordinationTree(visible)
  const descendants = new Map([...tree.children.keys()].map(id => [id, coordinationDescendants(tree.children, id)]))
  const workingIds = new Set<string>()
  for (const [id, entry] of activityById) if (entry.running) workingIds.add(id)
  for (const [id, members] of descendants) if (members.some(m => workingIds.has(m.id))) workingIds.add(id)
  const ids = new Map(visible.map(s => [s.id, s]))
  const placed = sessions.map(s => { if (!tree.nested.has(s.id)) return s; const root = ids.get(tree.root(s.id))!; return { ...s, categoryOverride: conversationFolder(root, folders), pinned: root.pinned } })
  const attention = categoryAttention(placed, statuses, errors, archived, folders)
  const roots = visible.filter(s => !tree.nested.has(s.id)).map(s => descendants.has(s.id) ? { ...s, lastActivityAt: Math.max(s.lastActivityAt, ...descendants.get(s.id)!.map(c => c.lastActivityAt)) } : s)
  const working = (s: SessionSummary) => workingIds.has(s.id), grouped = categoryGroups(roots, folders)
  return {
    activities: [...activityById.values()], counts: activityCounts([...activityById.values()]), workingIds: [...workingIds].sort(), attention, descendants,
    groups: {
      totals: new Map(grouped.categories.map(c => [c.id, c.sessions.length])),
      pinned: activeFirstConversations(orderedConversations(grouped.pinned, orders[conversationOrderKey('pinned', archived)]), working),
      categories: grouped.categories.filter(c => !hideEmpty || isCustomFolderId(c.id) || c.sessions.length > 0).map(c => {
        const order = orders[conversationOrderKey(c.id, archived)], members = new Set(c.sessions.map(s => s.id))
        return { ...c, working: c.sessions.some(working), manual: order?.some(id => members.has(id)) ?? false, sessions: folderPinnedFirst(activeFirstConversations(orderedConversations(c.sessions, order), working)) }
      })
    }
  }
}

/** The same results from what the sidebar now keeps between two changes, with the rows as they are drawn. */
function kept(state: State, before: { places?: Places; activities?: Activities }) {
  const { sessions, archived, folders, orders, hideEmpty } = state, options = { archived, folders, orders, hideEmpty }
  const where = before.places = places(before.places, sessions), activity = before.activities = activities(before.activities, sessions, state)
  const grouping = groupTree(where.list, archived), workingIds = workingConversations(activity.running, grouping.descendants)
  const groups = liveGroups(restingGroups(grouping, options), workingIds)
  return {
    activities: activity.all, counts: activity.counts, workingIds: [...workingIds].sort(), attention: folderAttention(activity, where, grouping, options),
    descendants: new Map([...grouping.descendants].map(([id, members]) => [id, members.map(m => current(where, m))])),
    groups: { totals: groups.totals, pinned: groups.pinned.map(s => current(where, s)), categories: groups.categories.map(c => ({ ...c, sessions: c.sessions.map(s => current(where, s)) })) }
  }
}

function random(seed: number) {
  const next = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const below = (n: number) => Math.floor(next() * n)
  return { below, chance: (p: number) => next() < p, pick: <T>(list: readonly T[]): T => list[below(list.length)] }
}
const FOLDERS: ConversationFolder[] = [{ id: 'folder:11111111-1111-4111-8111-111111111111', name: 'Research' }, { id: 'folder:22222222-2222-4222-8222-222222222222', name: 'Home' }]
const STATUSES: SessionStatus[] = ['idle', 'idle', 'idle', 'starting', 'running', 'waiting', 'error']
const TITLES = ['Fix the login bug', 'Weekly invoice', 'Launch video for X', 'Trip', 'Smart contract audit', 'Application Mac'], CWDS = ['/work', '/Users/a/code/webapp', '/Users/a/tools/apex', '/Users/a/Claude/notes']

function randomList(r: ReturnType<typeof random>, size: number): State {
  let serial = 0
  const add = (ids: string[]): SessionSummary => ({
    id: `s${serial++}`, title: r.pick(TITLES), cwd: r.pick(CWDS), accountId: null, pinned: r.chance(.1), pinnedInFolder: r.chance(.1), archived: r.chance(.15), createdAt: r.chance(.8) ? r.below(50) : undefined,
    lastActivityAt: r.below(60), source: 'relais', hasTranscript: true, status: r.pick(STATUSES), heldElsewhere: r.chance(.1),
    ...(ids.length && r.chance(.3) ? { coordinatorId: r.pick(ids) } : {}), ...(r.chance(.3) ? { categoryOverride: r.pick(['marketing', 'autre', FOLDERS[0].id, FOLDERS[1].id] as const) } : {})
  })
  const sessions: SessionSummary[] = []
  for (let i = 0; i < size; i++) sessions.push(add(sessions.map(s => s.id)))
  return { sessions, statuses: {}, backgrounds: {}, errors: {}, archived: false, folders: FOLDERS, orders: {}, hideEmpty: false }
}
/** One change as the store makes it: new objects for what changed, the same objects for the rest. */
function change(state: State, r: ReturnType<typeof random>): State {
  if (!state.sessions.length) return { ...state, sessions: randomList(r, 3).sessions }
  const target = r.pick(state.sessions), id = target.id, patch = (next: Partial<SessionSummary>) => ({ ...state, sessions: state.sessions.map(s => s.id === id ? { ...s, ...next } : s) })
  switch (r.below(16)) {
    case 0: case 1: return patch({ lastSignalAt: r.below(1_000), unread: r.chance(.5), revision: r.below(1_000) })
    case 2: case 3: return { ...state, statuses: { ...state.statuses, [id]: r.pick(STATUSES) } }
    case 4: return { ...state, backgrounds: { ...state.backgrounds, [id]: { count: r.below(3), tasks: [], unconfirmed: r.chance(.3) } } }
    case 5: return { ...state, backgrounds: Object.fromEntries(Object.entries(state.backgrounds).filter(([key]) => key !== id)) }
    case 6: return { ...state, errors: { ...state.errors, [id]: r.chance(.5) } }
    case 7: return patch({ background: { count: 1, tasks: [], unconfirmed: r.chance(.5) }, pendingMessages: { queued: r.below(2), unconfirmed: r.below(2) }, transition: r.chance(.2) ? 'switching' : undefined })
    case 8: return patch({ lastActivityAt: r.below(80), title: r.pick(TITLES), limit: r.chance(.3) ? { accountId: 'a' } as SessionSummary['limit'] : undefined })
    case 9: return patch(r.pick([{ pinned: !target.pinned }, { pinnedInFolder: !target.pinnedInFolder }, { archived: !target.archived }]))
    case 10: return patch({ coordinatorId: r.chance(.4) ? undefined : r.pick(state.sessions).id })
    case 11: return patch({ categoryOverride: r.pick([undefined, 'marketing', 'operation', FOLDERS[0].id] as const) })
    case 12: return { ...state, sessions: r.chance(.5) ? state.sessions.filter(s => s.id !== id) : [{ ...target, id: `new${r.below(1e6)}`, coordinatorId: undefined }, ...state.sessions] }
    case 13: return { ...state, orders: { ...state.orders, [conversationOrderKey(r.pick(['pinned', 'marketing', 'autre', 'dev', FOLDERS[0].id] as const), r.chance(.2))]: state.sessions.filter(() => r.chance(.4)).map(s => s.id).reverse() } }
    case 14: return { ...state, archived: !state.archived }
    default: return r.chance(.5) ? { ...state, hideEmpty: !state.hideEmpty } : { ...state, folders: state.folders.length ? [] : FOLDERS }
  }
}

it('places, orders and counts random lists exactly as 0.5.179 did, through any series of changes', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const r = random(seed), before = {}
    let state = randomList(r, seed % 9 === 0 ? 0 : 1 + r.below(45))
    for (let step = 0; step < 40; step++) {
      expect(kept(state, before), `seed ${seed}, step ${step}`).toEqual(reference(state))
      for (let changes = 1 + r.below(3); changes > 0; changes--) state = change(state, r)
    }
  }
})

it('keeps the same places after a signal, and gives each row its latest summary', () => {
  const state = randomList(random(7), 40), first = places(undefined, state.sessions)
  const signalled = state.sessions.map((s, i) => i === 3 ? { ...s, lastSignalAt: 9, unread: true, status: 'running' as const } : s), next = places(first, signalled)
  expect(next.list).toBe(first.list); expect(next.index).toBe(first.index)
  expect(current(next, first.list[3])).toBe(signalled[3])
  const moves: Partial<SessionSummary>[] = [{ id: 'other' }, { title: 'Other' }, { cwd: '/other' }, { projectId: 'p' }, { coordinatorId: 'other' }, { categoryOverride: 'operation' }, { pinned: !signalled[5].pinned }, { pinnedInFolder: !signalled[5].pinnedInFolder }, { archived: !signalled[5].archived }, { lastActivityAt: 999 }, { createdAt: 999 }]
  for (const move of moves) expect(places(next, signalled.map((s, i) => i === 5 ? { ...s, ...move } : s)).list, JSON.stringify(move)).not.toBe(first.list)
  // An organizer shows the date of its group, and stays the same object while neither changed.
  const organizer = { ...first.list[4], lastActivityAt: 500 }
  expect(current(next, organizer)).toEqual({ ...signalled[4], lastActivityAt: 500 }); expect(current(next, organizer)).toBe(current(next, { ...organizer }))
})
