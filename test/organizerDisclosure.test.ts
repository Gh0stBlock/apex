import {mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {describe,expect,it} from 'vitest'
import {organizerDisclosure,organizerIsExpanded} from '../src/shared/coordination'
import {Store} from '../src/main/store'

describe('Organizer disclosure priority',()=>{
  it('allows closing during search and while a child is selected, even with a stale expanded flag',()=>{
    const prefs={expandedOrganizers:['parent'],collapsedOrganizers:['parent']}
    expect(organizerIsExpanded('parent',prefs,{searching:true,activeInside:true})).toBe(false)
    expect(organizerIsExpanded('parent',{},{searching:true})).toBe(true)
    expect(organizerIsExpanded('parent',{},{activeInside:true})).toBe(true)
  })
  it('keeps a manually folded group closed through background reveals and allows deliberate reopening',()=>{
    const closed=organizerDisclosure({expandedOrganizers:['parent']},'parent',false)
    expect(organizerIsExpanded('parent',closed)).toBe(false)
    const background=organizerDisclosure(closed,'parent',true,false)
    expect(background).toEqual(closed)
    const opened=organizerDisclosure(background,'parent',true)
    expect(organizerIsExpanded('parent',opened)).toBe(true)
    expect(opened.collapsedOrganizers).not.toContain('parent')
  })
  it('updates one group against current preferences without losing other groups',()=>{
    const first=organizerDisclosure({expandedOrganizers:['one','two']},'one',false)
    const second=organizerDisclosure(first,'three',true)
    expect(second).toEqual({expandedOrganizers:['two','three'],collapsedOrganizers:['one']})
    expect(organizerIsExpanded('one',second,{activeInside:true})).toBe(false)
  })
  it('persists manual folding across restart and ignores legacy/background open arrays',()=>{
    const store=new Store(mkdtempSync(join(tmpdir(),'apex-disclosure-')))
    store.setOrganizerExpanded('parent',true)
    store.setOrganizerExpanded('parent',false)
    store.flush()
    const reopened=new Store(store.dir)
    reopened.setOrganizerExpanded('parent',true,false)
    reopened.patchPrefs({expandedOrganizers:['parent','another']})
    expect(organizerIsExpanded('parent',reopened.state.prefs,{searching:true,activeInside:true})).toBe(false)
    expect(reopened.state.prefs.expandedOrganizers).toEqual(['another'])
    reopened.setOrganizerExpanded('parent',true)
    expect(organizerIsExpanded('parent',reopened.state.prefs)).toBe(true)
    reopened.flush()
  })
})
