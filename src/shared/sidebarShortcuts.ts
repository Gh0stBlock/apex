export const SIDEBAR_SHORTCUTS = ['scheduled', 'artifacts', 'wallet'] as const
/** A few at most: a longer list would be a second Pinned section. */
export const MAX_CONVERSATION_SHORTCUTS = 4
export type ToolShortcut = typeof SIDEBAR_SHORTCUTS[number]
export type SidebarShortcut = ToolShortcut | `conversation:${string}`

export const conversationShortcut = (id: string): SidebarShortcut => `conversation:${id}`
/** The conversation a shortcut opens, or undefined for a tool. */
export const shortcutConversation = (shortcut: SidebarShortcut): string | undefined => shortcut.startsWith('conversation:') ? shortcut.slice('conversation:'.length) : undefined

function isShortcut(value: unknown): value is SidebarShortcut {
  return typeof value === 'string' && (SIDEBAR_SHORTCUTS.some(shortcut => shortcut === value) || /^conversation:[^\s\u0000-\u001f\u007f]{1,256}$/.test(value))
}

export function storedSidebarShortcuts(value: unknown): SidebarShortcut[] {
  if (!Array.isArray(value)) return []
  let conversations = 0
  return [...new Set(value.slice(0, 50).filter(isShortcut))].filter(shortcut => !shortcutConversation(shortcut) || ++conversations <= MAX_CONVERSATION_SHORTCUTS)
}

/** Adds a conversation after the ones already there, or removes it. Undefined when there is no place left. */
export function toggledConversationShortcut(shortcuts: readonly SidebarShortcut[], id: string, exists: (id: string) => boolean): SidebarShortcut[] | undefined {
  const key = conversationShortcut(id)
  if (shortcuts.includes(key)) return shortcuts.filter(shortcut => shortcut !== key)
  // A conversation removed from Apex has no button left to remove: it gives its place back here.
  const kept = shortcuts.filter(shortcut => {const target = shortcutConversation(shortcut); return !target || exists(target)})
  const last = kept.findLastIndex(shortcut => !!shortcutConversation(shortcut))
  const next = [...kept.slice(0, last + 1), key, ...kept.slice(last + 1)]
  return next.filter(shortcutConversation).length > MAX_CONVERSATION_SHORTCUTS ? undefined : next
}
