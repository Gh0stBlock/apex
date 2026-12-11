import {describe,expect,it} from 'vitest'
import {menuFocusIndex,menuPosition,MenuSearch} from '../src/renderer/src/menuNavigation'

describe('Menu navigation and viewport bounds',()=>{
  it('wraps directional keys, supports endpoints and handles an empty enabled list',()=>{
    const labels=['First','Second','Third']
    expect(menuFocusIndex(labels,2,'ArrowDown')).toBe(0)
    expect(menuFocusIndex(labels,0,'ArrowUp')).toBe(2)
    expect(menuFocusIndex(labels,-1,'ArrowUp')).toBe(2)
    expect(menuFocusIndex(labels,2,'Home')).toBe(0)
    expect(menuFocusIndex(labels,0,'End')).toBe(2)
    expect(menuFocusIndex([],0,'ArrowDown')).toBe(-1)
  })
  it('supports accented multi-character search and repeated-letter cycling',()=>{
    const labels=['Claude','Codex','Écriture'],search=new MenuSearch()
    expect(menuFocusIndex(labels,0,'c',search.type('c',1000))).toBe(1)
    expect(menuFocusIndex(labels,1,'c',search.type('c',1100))).toBe(0)
    expect(menuFocusIndex(labels,0,'o',search.type('o',1200))).toBe(1)
    expect(menuFocusIndex(labels,0,'e',search.type('e',2000))).toBe(2)
    expect(menuFocusIndex(labels,0,'z','z')).toBe(-1)
  })
  it('flips and bounds a large picker rather than clipping options outside a narrow window',()=>{
    const position=menuPosition({left:290,right:310,top:380,bottom:408},{width:340,height:600},{width:320,height:420},'down','right')
    expect(position.left).toBe(8);expect(position.width).toBe(304)
    expect(position.top).toBeGreaterThanOrEqual(8)
    expect(position.top+position.maxHeight).toBeLessThanOrEqual(412)
  })
  it('clamps context menus placed at the left/bottom edges using measured height',()=>{
    const position=menuPosition({left:-10,right:-10,top:700,bottom:700},{width:220,height:160},{width:800,height:720},'down','left',0)
    expect(position.left).toBe(8);expect(position.top).toBe(540)
  })
})
