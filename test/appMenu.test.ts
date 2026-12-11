import {expect,it} from 'vitest'
import type {MenuItemConstructorOptions} from 'electron'
import {appMenuTemplate} from '../src/main/appMenu'

const roles=(items:MenuItemConstructorOptions[]):string[]=>items.flatMap(item=>[...(item.role?[item.role]:[]),...(Array.isArray(item.submenu)?roles(item.submenu):[])])

it('keeps the default macOS menu without the About panel item',()=>{
  const all=roles(appMenuTemplate('Apex'))
  expect(all).not.toContain('about')
  expect(all).toEqual(['services','hide','hideOthers','unhide','quit','fileMenu','editMenu','viewMenu','windowMenu'])
  expect(appMenuTemplate('Apex')[0].label).toBe('Apex')
})
