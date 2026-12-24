import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {expect, it} from 'vitest'
import {Store} from '../src/main/store'
import {MAX_CONVERSATION_SHORTCUTS, storedSidebarShortcuts, toggledConversationShortcut, type SidebarShortcut} from '../src/shared/sidebarShortcuts'

it('keeps known tools and a few conversations, and drops what it cannot read', () => {
  expect(storedSidebarShortcuts(undefined)).toEqual([])
  expect(storedSidebarShortcuts(['artifacts', 'conversation:a', 'artifacts', 'unknown', 'conversation:', 'conversation:a b', 7])).toEqual(['artifacts', 'conversation:a'])
  const many = Array.from({length: MAX_CONVERSATION_SHORTCUTS + 2}, (_, index) => `conversation:${index}`)
  expect(storedSidebarShortcuts([...many, 'scheduled'])).toEqual([...many.slice(0, MAX_CONVERSATION_SHORTCUTS), 'scheduled'])
})

it('adds a conversation after the others, removes it, and refuses one too many', () => {
  const all = () => true, tools: SidebarShortcut[] = ['artifacts']
  const one = toggledConversationShortcut(tools, 'a', all)!, two = toggledConversationShortcut(one, 'b', all)!
  expect(two).toEqual(['conversation:a', 'conversation:b', 'artifacts'])
  expect(toggledConversationShortcut(two, 'a', all)).toEqual(['conversation:b', 'artifacts'])
  const full = Array.from({length: MAX_CONVERSATION_SHORTCUTS}, (_, index) => `conversation:${index}` as const)
  expect(toggledConversationShortcut(full, 'x', all)).toBeUndefined()
  expect(toggledConversationShortcut(full, 'x', id => id !== '0')).toEqual([...full.slice(1), 'conversation:x'])
})

it('remembers quick access and the folded pins after a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apex-quick-access-'))
  try {
    const store = new Store(dir)
    expect(store.state.prefs.pinnedCollapsed).toBeUndefined()
    store.patchPrefs({sidebarShortcuts: ['conversation:a', 'artifacts'], pinnedCollapsed: true}); store.flush()
    expect(new Store(dir).state.prefs).toMatchObject({sidebarShortcuts: ['conversation:a', 'artifacts'], pinnedCollapsed: true})
  } finally {rmSync(dir, {recursive: true, force: true})}
})
