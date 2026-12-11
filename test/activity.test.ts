import {describe,expect,it} from 'vitest'
import {activityCounts,conversationActivity,recentlyFinished,RECENTLY_FINISHED_MS} from '../src/shared/activity'
import type {SessionSummary} from '../src/shared/types'

const summary=(patch:Partial<SessionSummary>={}):SessionSummary=>({id:'thread',title:'Thread',accountId:'cli',cwd:'/work',pinned:false,archived:false,lastActivityAt:1,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false,...patch})
describe('Shared conversation activity',()=>{
  it('keeps a conversation that finished within the last hour, never one still working, needing attention or never run',()=>{
    const now=10*RECENTLY_FINISHED_MS
    const finished=(patch:Partial<SessionSummary>,at:number)=>{const s=summary({...patch,lastActivityAt:at});return recentlyFinished(s,conversationActivity(s),now)}
    expect(finished({},now-5*60_000)).toBe(true)
    expect(finished({},now+2000)).toBe(true) // Ended after the panel last read the clock.
    expect(finished({},now-RECENTLY_FINISHED_MS)).toBe(false)
    expect(finished({status:'running'},now-1000)).toBe(false)
    expect(finished({status:'error'},now-1000)).toBe(false)
    expect(finished({heldElsewhere:true},now-1000)).toBe(false)
    expect(finished({hasTranscript:false},now-1000)).toBe(false)
    expect(finished({},0)).toBe(false)
  })
  it('distinguishes a first response, a queued prompt and a foreign open conversation',()=>{
    expect(conversationActivity(summary({status:'starting'}))).toMatchObject({kind:'starting',running:true,queued:0,canStopForeground:true})
    expect(conversationActivity(summary({pendingMessages:{queued:1,unconfirmed:0}}))).toMatchObject({kind:'queued',running:false,canStopForeground:false})
    expect(conversationActivity(summary({heldElsewhere:true}))).toMatchObject({kind:'external',running:false,canStopLocal:false})
    // Apex still owns its own background task when another app opens the same native session.
    expect(conversationActivity(summary({heldElsewhere:true,background:{count:1,tasks:[],lastSignalAt:1}}))).toMatchObject({canStopLocal:true})
    expect(conversationActivity(summary({heldElsewhere:true,status:'running'}))).toMatchObject({canStopForeground:true,canStopLocal:false})
    expect(conversationActivity(summary({transition:'switching',status:'starting',background:{count:1,tasks:[],lastSignalAt:1}}))).toMatchObject({canStopForeground:true,canStopLocal:false})
    expect(conversationActivity(summary())).toMatchObject({kind:'idle',running:false,attention:false})
  })
  it('keeps attention visible alongside continuing background work',()=>{
    const background={count:2,tasks:[],lastSignalAt:100}
    expect(conversationActivity(summary({background}),{error:true})).toMatchObject({kind:'error',running:true,attention:true,background:2,canStopForeground:false})
    expect(conversationActivity(summary({background}))).toMatchObject({canStopLocal:true})
    expect(conversationActivity(summary({background,limit:{accountId:'cli'}}))).toMatchObject({kind:'limited',running:true,attention:true})
    expect(conversationActivity(summary({background,status:'waiting'}))).toMatchObject({kind:'waiting',running:true,attention:true,canStopForeground:true})
  })
  it('does not call disconnected background tasks running, and uses the newest actual signal',()=>{
    expect(conversationActivity(summary({lastSignalAt:200,background:{count:3,tasks:[],lastSignalAt:100,unconfirmed:true},pendingMessages:{queued:0,unconfirmed:1}}))).toMatchObject({kind:'unconfirmed',running:false,attention:true,background:0,unconfirmed:4,lastSignalAt:200,canStopLocal:false})
  })
  it('shows engine transitions and counts queue, foreground and review independently',()=>{
    const switching=conversationActivity(summary({transition:'switching'}))
    const running=conversationActivity(summary({status:'running',pendingMessages:{queued:2,unconfirmed:0}}))
    const review=conversationActivity(summary({background:{count:1,tasks:[],lastSignalAt:1}}),{error:true})
    expect(switching).toMatchObject({kind:'switching',running:true})
    expect(activityCounts([switching,running,review])).toEqual({running:3,waiting:1,review:1})
  })
})
