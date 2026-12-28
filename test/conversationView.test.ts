import {describe,expect,it,vi} from 'vitest'
import {readConversationView} from '../src/main/conversationView'
import {ViewRevisions} from '../src/main/viewRevisions'
import type {SessionSummary} from '../src/shared/types'
import {coordinationTree} from '../src/shared/coordination'
import {navigationFixture} from './navigationFixture'

it.each(['claude','codex'] as const)('keeps manual and PR-derived groups in %s window snapshots',async provider=>{
  for(const placement of ['manual','origin'] as const){
    const t=navigationFixture(provider,placement)
    try{
      const before=t.engines.summaries(),opened=await t.read('first')
      expect(before.find(item=>item.id==='first')?.coordinatorId).toBe('organizer')
      const replaced=before.map(item=>item.id==='first'?opened.summary:item)
      expect(coordinationTree(replaced).root('first')).toBe('organizer')
      expect(opened.summary).toEqual(before.find(item=>item.id==='first'))
    }finally{t.dispose()}
  }
})
it('resolves group placement after the native read, including an explicit removal during that read',async()=>{
  const t=navigationFixture()
  try{
    let finish!:()=>void;t.waits.set('first',new Promise(resolve=>{finish=resolve}))
    const pending=t.read('first')
    t.coordination.place('first',null);finish()
    expect((await pending).summary.coordinatorId).toBeUndefined()
    expect(coordinationTree(t.engines.summaries()).root('first')).toBe('first')
  }finally{t.dispose()}
})
it('preserves snapshot data while stamping the current navigation summary, status and event sequence',async()=>{
  const t=navigationFixture()
  try{
    const result=await readConversationView(t.engines,'first',{}, {summary:value=>({...value,revision:20,status:'running'}),sequence:()=>10})
    expect(result).toMatchObject({status:'running',revision:20,eventSequence:10,summary:{coordinatorId:'organizer'}})
    expect(result.items.map(item=>item.id)).toEqual(['first-prompt','first-answer'])
    expect(t.engines.summaries().find(item=>item.id==='first')?.revision).toBeUndefined()
  }finally{t.dispose()}
})

describe('Summary revisions sent to windows',()=>{
  const summary=(id:string,patch:Partial<SessionSummary>={}):SessionSummary=>({id,title:id,cwd:'/work',accountId:null,pinned:false,archived:false,lastActivityAt:1,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false,...patch})
  it('keeps the revision of an unchanged summary and bumps it only when its content changes',()=>{
    const revisions=new ViewRevisions(),first=summary('a')
    expect(revisions.summary(first).revision).toBe(1)
    const again=revisions.summary({...first})
    expect(again.revision).toBe(1);expect(again).not.toBe(first);expect(first.revision).toBeUndefined()
    expect(revisions.summary(summary('a',{title:'Renamed'})).revision).toBe(2)
    // Back to an earlier content is still a change for windows that saw the rename.
    expect(revisions.summary(first).revision).toBe(3)
    expect(revisions.summary(summary('b')).revision).toBe(1);expect(revisions.summary(summary('a')).revision).toBe(3)
  })
  it('hands back the same versioned copy of an unchanged summary object without serializing it again',()=>{
    const revisions=new ViewRevisions(),a=summary('a')
    // Cold: nothing sent yet.
    expect(revisions.unchanged(a)).toBe(false)
    const first=revisions.summary(a)
    expect(revisions.unchanged(a)).toBe(true)
    const stringify=vi.spyOn(JSON,'stringify')
    try{
      expect(revisions.summary(a)).toBe(first)
      expect(stringify).not.toHaveBeenCalled()
    }finally{stringify.mockRestore()}
    // A session event for that conversation: the same object is stamped newer.
    revisions.next('a')
    expect(revisions.unchanged(a)).toBe(false)
    const second=revisions.summary(a)
    expect(second.revision).toBe(3);expect(revisions.summary(a)).toBe(second)
    // Another content sent meanwhile: the older object is compared again, never reused as is.
    expect(revisions.summary(summary('a',{title:'Other'})).revision).toBe(4)
    expect(revisions.unchanged(a)).toBe(false)
    expect(revisions.summary(a).revision).toBe(5)
  })
  it('never sends an unchanged summary at a revision older than a session event already sent',()=>{
    const revisions=new ViewRevisions(),a=summary('a')
    expect(revisions.summary(a).revision).toBe(1)
    expect(revisions.next('a')).toBe(2)
    expect(revisions.summary(a).revision).toBe(3);expect(revisions.summary(a).revision).toBe(3)
  })
  it('stamps a window snapshot with the catalog revision while nothing changed, and a newer one after a change',async()=>{
    const t=navigationFixture(),revisions=new ViewRevisions()
    try{
      const catalog=t.engines.summaries().map(value=>revisions.summary(value)),listed=catalog.find(item=>item.id==='first')!
      const versions={summary:(value:SessionSummary)=>revisions.summary(value),sequence:()=>undefined}
      expect((await readConversationView(t.engines,'first',{},versions)).revision).toBe(listed.revision)
      t.coordination.place('first',null)
      const moved=await readConversationView(t.engines,'first',{},versions)
      expect(moved.summary.coordinatorId).toBeUndefined();expect(moved.revision).toBe(listed.revision!+1)
    }finally{t.dispose()}
  })
  it('prunes removed conversations from viewRevisions while keeping revisions monotonic if one returns',()=>{
    const revisions=new ViewRevisions(),a=summary('a'),b=summary('b')
    // Cold state: empty catalog.
    expect(revisions.catalog([])).toEqual([])
    const first=revisions.catalog([a,b])
    expect(first.map(s=>s.revision)).toEqual([1,1])
    expect(revisions.unchanged(a)).toBe(true)
    expect(revisions.unchanged(b)).toBe(true)
    // Removing b drops its cached serialized summary from viewRevisions while keeping a intact.
    revisions.catalog([a])
    expect(revisions.unchanged(a)).toBe(true)
    expect(revisions.unchanged(b)).toBe(false)
    expect(((revisions as any).sent as Map<string,unknown>).has('b')).toBe(false)
    // If b ever returns, its revision stays strictly greater than the revision windows already saw.
    const back=revisions.catalog([a,b])
    expect(back.find(s=>s.id==='b')?.revision).toBeGreaterThan(1)
    // Large churn bounds both sent and revisions maps.
    for(let i=0;i<1200;i++)revisions.summary(summary(`gone-${i}`))
    revisions.catalog([a])
    expect(((revisions as any).sent as Map<string,unknown>).size).toBe(1)
    expect(((revisions as any).revisions as Map<string,unknown>).size).toBeLessThanOrEqual(1025)
  })
})
