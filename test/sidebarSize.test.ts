import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it} from 'vitest'
import {Store} from '../src/main/store'
import {DEFAULT_SIDEBAR_WIDTH,MAX_SIDEBAR_WIDTH,MIN_SIDEBAR_WIDTH,draggedSidebarWidth,effectiveSidebarWidth,storedSidebarWidth} from '../src/shared/sidebarSize'

const stores:Store[]=[]
afterEach(()=>{for(const store of stores.splice(0)){store.flush();rmSync(store.dir,{recursive:true,force:true})}})
describe('Sidebar resize bounds and persistence',()=>{
  it('normalizes stored values to integer pixels within useful bounds',()=>{
    expect(storedSidebarWidth(321.6)).toBe(322)
    expect(storedSidebarWidth(-1)).toBe(MIN_SIDEBAR_WIDTH)
    expect(storedSidebarWidth(5000)).toBe(MAX_SIDEBAR_WIDTH)
    for(const value of [null,undefined,'400',NaN,Infinity]) expect(storedSidebarWidth(value)).toBe(DEFAULT_SIDEBAR_WIDTH)
  })
  it('keeps space for the conversation without overwriting a wide saved preference on a narrow window',()=>{
    const preferred=560
    expect(effectiveSidebarWidth(preferred,900)).toBe(360)
    expect(storedSidebarWidth(preferred)).toBe(560)
    expect(effectiveSidebarWidth(preferred,1320)).toBe(560)
    expect(effectiveSidebarWidth(280,900)).toBe(280)
  })
  it('uses pointer delta without jumping when the handle is grabbed off-center',()=>{
    expect(draggedSidebarWidth(280,277,377,1320)).toBe(380)
    expect(draggedSidebarWidth(280,277,-100,1320)).toBe(MIN_SIDEBAR_WIDTH)
    expect(draggedSidebarWidth(280,277,1000,900)).toBe(360)
    expect(draggedSidebarWidth(280,NaN,1000,1320)).toBe(280)
  })
  it('persists the preferred width and preserves it across unrelated preference/session updates',()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-sidebar-size-')),store=new Store(dir);stores.push(store)
    store.patchPrefs({sidebarWidth:420})
    store.patchPrefs({language:'en',collapsedCategories:{operation:true}})
    store.patchSession('task',{title:'Ongoing work',accountId:'a'})
    store.flush()
    const loaded=new Store(dir)
    expect(loaded.state.prefs.sidebarWidth).toBe(420)
    expect(loaded.session('task').title).toBe('Ongoing work')
    loaded.flush()
    writeFileSync(store.file,JSON.stringify({...store.state,prefs:{...store.state.prefs,sidebarWidth:'invalid'}}))
    const invalid=new Store(dir)
    expect(invalid.state.prefs.sidebarWidth).toBe(DEFAULT_SIDEBAR_WIDTH)
    invalid.flush()
  })
})
