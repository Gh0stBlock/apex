import {describe,expect,it} from 'vitest'
import {categoryAttention} from '../src/shared/attention'
import type {SessionSummary} from '../src/shared/types'

const session=(id:string,patch:Partial<SessionSummary>={}):SessionSummary=>({id,title:`Task ${id}`,cwd:'/work',accountId:'a',pinned:false,archived:false,lastActivityAt:0,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false,categoryOverride:'operation',...patch})
describe('Category attention',()=>{
  it('reports waiting questions/approvals and errors, but not normal running/idle work',()=>{
    const entries=[session('question',{status:'waiting'}),session('failed',{status:'error'}),session('running',{status:'running'}),session('done')]
    expect(categoryAttention(entries,{},{}).operation).toEqual([{id:'question',title:'Task question',reason:'waiting'},{id:'failed',title:'Task failed',reason:'error'}])
  })
  it('uses live status and unread failure state rather than stale catalog state',()=>{
    const entries=[session('answered',{status:'waiting'}),session('failed-turn')]
    expect(categoryAttention(entries,{answered:'running'},{'failed-turn':true}).operation.map(entry=>entry.id)).toEqual(['failed-turn'])
    expect(categoryAttention(entries,{answered:'idle'},{}).operation).toEqual([])
  })
  it('includes alerts beyond the first page and keeps category overrides, pins and archives distinct',()=>{
    const entries=[...Array.from({length:20},(_,index)=>session(String(index))),session('hidden',{status:'waiting',categoryOverride:'productivite'}),session('pin',{pinned:true,status:'waiting'}),session('archive',{archived:true,status:'waiting'})]
    const active=categoryAttention(entries,{},{}),archived=categoryAttention(entries,{},{},true)
    expect(active.productivite.map(entry=>entry.id)).toEqual(['hidden'])
    expect(active.operation).toEqual([])
    expect(archived.operation.map(entry=>entry.id)).toEqual(['archive'])
  })
})
