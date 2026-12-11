import type {MenuItemConstructorOptions} from 'electron'

/**
 * Electron's default macOS menu without "About Apex": the standard About panel kept reopening over Apex
 * (2026-12-06) although nothing in Apex opens it, so the menu item that does is gone. Every other default
 * item and shortcut stays (Hide, Quit, Close, Undo to Select All, Reload, zoom, full screen, Minimize).
 */
export function appMenuTemplate(name: string): MenuItemConstructorOptions[] {
  return [
    {label: name, submenu: [{role: 'services'}, {type: 'separator'}, {role: 'hide'}, {role: 'hideOthers'}, {role: 'unhide'}, {type: 'separator'}, {role: 'quit'}]},
    {role: 'fileMenu'},
    {role: 'editMenu'},
    {role: 'viewMenu'},
    {role: 'windowMenu'}
  ]
}
