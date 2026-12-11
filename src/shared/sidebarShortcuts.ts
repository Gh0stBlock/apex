export const SIDEBAR_SHORTCUTS = ['scheduled', 'artifacts', 'wallet'] as const
export type SidebarShortcut = typeof SIDEBAR_SHORTCUTS[number]

export function storedSidebarShortcuts(value: unknown): SidebarShortcut[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.slice(0, SIDEBAR_SHORTCUTS.length).filter(
    (id): id is SidebarShortcut => SIDEBAR_SHORTCUTS.some(shortcut => shortcut === id)
  ))]
}
