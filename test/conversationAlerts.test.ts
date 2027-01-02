import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it} from 'vitest'
import {ASKED_FOR_MS,ConversationAlerts,type AskedMark} from '../src/main/conversationAlerts'
import {doneText,errorText} from '../src/main/notificationText'
import {Store} from '../src/main/store'
import type {SessionSummary} from '../src/shared/types'

type Patch=Partial<SessionSummary>
const DONE=doneText('Fixed.'),FAILED=errorText('timeout')

function fixture(conversations:Record<string,Patch>,store?:Store) {
  let now=Date.UTC(2026,11,23,20,0)
  const marks=new Map<string,AskedMark>(),expected=new Set<string>()
  const list=()=>Object.entries(conversations).map(([id,patch])=>({id,title:id,cwd:'/work',pinned:false,archived:false,lastActivityAt:0,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false,...patch}) as SessionSummary)
  const alerts=new ConversationAlerts({
    now:()=>now,
    summary:id=>list().find(item=>item.id===id),
    members:id=>list().filter(item=>item.coordinatorId===id),
    expects:id=>expected.has(id),
    read:id=>store?store.session(id).asked:marks.get(id),
    write:(id,mark)=>{if(store)store.patchSession(id,{asked:mark});else if(mark)marks.set(id,mark);else marks.delete(id)}
  })
  return {alerts,expected,set:(id:string,patch:Patch)=>{conversations[id]={...conversations[id],...patch}},later:(ms:number)=>{now+=ms},
    done:(id:string)=>alerts.shows(id,DONE,'result'),failed:(id:string)=>alerts.shows(id,FAILED,'result')}
}

describe('Which finished turns reach the user',()=>{
  it('announces what the user asked for once, and stays quiet when agents wake a conversation',()=>{
    const t=fixture({chat:{}})
    expect(t.done('chat')).toBe(false)
    t.alerts.asked('chat')
    expect([t.done('chat'),t.done('chat')]).toEqual([true,false])
  })
  it('announces the first answer, then only the end of the work it left running',()=>{
    const t=fixture({chat:{background:{count:1,tasks:[]} as never}})
    t.alerts.asked('chat')
    expect([t.done('chat'),t.done('chat'),t.done('chat')]).toEqual([true,false,false])
    t.set('chat',{background:undefined})
    expect([t.done('chat'),t.done('chat')]).toEqual([true,false])
  })
  it('announces a new request even while the previous one is still running',()=>{
    const t=fixture({chat:{background:{count:1,tasks:[]} as never}})
    t.alerts.asked('chat');t.done('chat');t.alerts.asked('chat')
    expect([t.done('chat'),t.done('chat')]).toEqual([true,false])
  })
  it('follows an organizer with four workers: its answer, then its final report, and no worker',()=>{
    const workers=['w1','w2','w3','w4'],t=fixture({lead:{},...Object.fromEntries(workers.map(id=>[id,{status:'running',coordinatorId:'lead'} as Patch]))})
    t.alerts.asked('lead')
    const pings:string[]=[]
    const turn=(id:string)=>{if(t.done(id))pings.push(id);pings.push(...t.alerts.released(id).map(organizer=>`${organizer} released`))}
    turn('lead')
    for(const id of workers.slice(0,3)){t.set(id,{status:'idle'});turn(id);turn('lead')}
    // The last worker wakes the organizer before its own turn ends: the organizer's report is the news.
    t.set('lead',{status:'running'});t.set('w4',{status:'idle'});turn('w4')
    t.set('lead',{status:'idle'});turn('lead')
    expect(pings).toEqual(['lead','lead'])
  })
  it('announces the organizer when its last worker ends without waking it',()=>{
    const t=fixture({lead:{},w1:{status:'running',coordinatorId:'lead'},w2:{status:'running',coordinatorId:'lead'}})
    t.alerts.asked('lead');expect(t.done('lead')).toBe(true)
    t.set('w1',{status:'idle'});expect(t.alerts.released('w1')).toEqual([])
    t.set('w2',{status:'error'});expect([t.alerts.released('w2'),t.alerts.released('w2')]).toEqual([['lead'],[]])
    expect(t.done('lead')).toBe(false)
  })
  it('announces a grouped conversation the user wrote to directly',()=>{
    const t=fixture({lead:{status:'running'},w1:{coordinatorId:'lead'}})
    t.alerts.asked('w1')
    expect(t.done('w1')).toBe(true)
  })
  it('leaves an error to a working organizer, and shows every other one',()=>{
    const t=fixture({lead:{status:'running'},w1:{coordinatorId:'lead'},chat:{},orphan:{coordinatorId:'gone'}})
    expect([t.failed('w1'),t.failed('chat'),t.failed('orphan')]).toEqual([false,true,true])
    t.set('lead',{status:'idle'});expect(t.failed('w1')).toBe(true)
    t.set('lead',{status:'running'});t.alerts.asked('w1')
    // An error does not spend the request: the retry that succeeds is announced too.
    expect([t.failed('w1'),t.done('w1')]).toEqual([true,true])
  })
  it('always shows a question, a decision and anything it cannot recognize, never a pause',()=>{
    const t=fixture({lead:{status:'running'},w1:{coordinatorId:'lead'}})
    expect(t.alerts.shows('w1','Question : Which branch?','attention')).toBe(true)
    expect(t.alerts.shows('w1',doneText('Ready.\n\n[ATTENTION] Merge it today or on Monday?'),'result')).toBe(true)
    expect(t.alerts.shows('w1','Something new','result')).toBe(true)
    expect(t.alerts.shows('unknown',DONE,'result')).toBe(true)
    t.alerts.asked('w1')
    expect(t.alerts.shows('w1','Pause réserve : reprise automatique prévue','progress')).toBe(false)
    expect(t.done('w1')).toBe(true)
  })
  it('forgets a stopped request, a refused one and one older than a week',async()=>{
    const t=fixture({chat:{}})
    t.alerts.asked('chat');t.alerts.cancel('chat');expect(t.done('chat')).toBe(false)
    await expect(t.alerts.during('chat',()=>Promise.reject(Error('refused')))).rejects.toThrow('refused')
    expect(t.done('chat')).toBe(false)
    t.alerts.asked('chat');t.later(ASKED_FOR_MS);expect(t.done('chat')).toBe(false)
  })
  it('keeps the previous request when a second one is refused, and counts a turn that ends before the call returns',async()=>{
    const t=fixture({chat:{}})
    t.alerts.asked('chat');t.later(1)
    await t.alerts.during('chat',()=>Promise.reject(Error('refused'))).catch(()=>undefined)
    expect(t.done('chat')).toBe(true)
    let quick=false
    await t.alerts.during('chat',async()=>{quick=t.done('chat')})
    expect([quick,t.done('chat')]).toEqual([true,false])
  })
  it('announces both turns when the previous one ends while the next message is on its way',async()=>{
    const t=fixture({chat:{status:'running'}})
    t.alerts.asked('chat')
    const pings:boolean[]=[]
    // Antigravity waits for the running turn before it sends a message whose model or effort changed.
    await t.alerts.during('chat',async()=>{t.set('chat',{status:'idle'});pings.push(t.done('chat'));t.set('chat',{status:'running'})})
    t.set('chat',{status:'idle'})
    expect([...pings,t.done('chat'),t.done('chat')]).toEqual([true,true,false])
  })
  it('does not announce the previous turn again when the message sent meanwhile is refused',async()=>{
    const t=fixture({chat:{status:'running'}})
    t.alerts.asked('chat');t.later(1)
    await t.alerts.during('chat',async()=>{t.set('chat',{status:'idle'});expect(t.done('chat')).toBe(true);throw Error('refused')}).catch(()=>undefined)
    expect(t.done('chat')).toBe(false)
  })
  it('counts a quick answer once when it leaves background work, then announces its end',async()=>{
    const t=fixture({chat:{}})
    await t.alerts.during('chat',async()=>{t.set('chat',{background:{count:1,tasks:[]} as never});expect(t.done('chat')).toBe(true)})
    expect(t.done('chat')).toBe(false)
    t.set('chat',{background:undefined});expect([t.done('chat'),t.done('chat')]).toEqual([true,false])
  })
})

describe('A group that is not finished yet',()=>{
  const paused={limit:{accountId:'a',reserve:true,autoResume:true}} as Patch
  it('waits for a conversation paused on its quota until it has resumed and ended',()=>{
    const t=fixture({lead:{},w1:{status:'running',coordinatorId:'lead'},w2:{status:'running',coordinatorId:'lead'}})
    t.alerts.asked('lead');expect(t.done('lead')).toBe(true)
    t.set('w1',{status:'idle',...paused});t.set('w2',{status:'idle'})
    expect([t.alerts.released('w2'),t.done('lead')]).toEqual([[],false])
    t.set('w1',{limit:undefined});expect(t.done('lead')).toBe(true)
  })
  it('stops waiting for a pause that needs the user',()=>{
    const t=fixture({lead:{},w1:{coordinatorId:'lead',limit:{accountId:'a',autoResume:false} as never}})
    t.alerts.asked('lead');expect([t.done('lead'),t.done('lead')]).toEqual([true,false])
  })
  it('waits for the workers of a project orchestrator, then announces the organizer once',()=>{
    const t=fixture({lead:{},middle:{coordinatorId:'lead'},w1:{status:'running',coordinatorId:'middle',pinned:true}})
    t.alerts.asked('lead');expect([t.done('lead'),t.alerts.released('middle')]).toEqual([true,[]])
    t.set('w1',{status:'idle'});expect([t.alerts.released('w1'),t.alerts.released('w1')]).toEqual([['lead'],[]])
  })
  it('waits for conversations still in line for a slot and for mail held for the organizer',()=>{
    const t=fixture({lead:{},w1:{coordinatorId:'lead'}})
    t.expected.add('lead');t.alerts.asked('lead')
    expect([t.done('lead'),t.alerts.released('w1'),t.done('lead')]).toEqual([true,[],false])
    t.expected.clear();expect(t.done('lead')).toBe(true)
  })
  it('survives a group link that loops',()=>{
    const t=fixture({a:{coordinatorId:'b'},b:{coordinatorId:'a'}})
    t.alerts.asked('a');expect([t.done('a'),t.alerts.released('b')]).toEqual([true,[]])
  })
})

describe('A conversation the user opens',()=>{
  it('announces a first answer that ends before the engine confirms the start, once',async()=>{
    const conversations:Record<string,Patch>={},t=fixture(conversations),pings:boolean[]=[]
    await t.alerts.opened('new',async()=>{t.set('new',{});pings.push(t.done('new'))})
    expect([...pings,t.done('new')]).toEqual([true,false])
  })
  it('announces a first answer that comes later, and its background work once',async()=>{
    const t=fixture({})
    await t.alerts.opened('slow',async()=>{t.set('slow',{status:'running'})})
    t.set('slow',{status:'idle'});expect([t.done('slow'),t.done('slow')]).toEqual([true,false])
    await t.alerts.opened('busy',async()=>{t.set('busy',{background:{count:1,tasks:[]} as never});expect(t.done('busy')).toBe(true)})
    expect(t.done('busy')).toBe(false)
    t.set('busy',{background:undefined});expect(t.done('busy')).toBe(true)
  })
  it('leaves nothing behind when the engine refuses it or the user stops it first',async()=>{
    const t=fixture({})
    await expect(t.alerts.opened('refused',async()=>{t.set('refused',{});throw Error('refused')})).rejects.toThrow('refused')
    await t.alerts.opened('stopped',async()=>{t.set('stopped',{});t.alerts.cancel('stopped')})
    expect([t.done('refused'),t.done('stopped')]).toEqual([false,false])
  })
})

describe('After a restart',()=>{
  const dirs:string[]=[]
  const folder=()=>{const dir=mkdtempSync(join(tmpdir(),'apex-alerts-'));dirs.push(dir);return dir}
  afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})

  it('still announces a request that was paused, resumed and failed once on the way, exactly twice',()=>{
    const dir=folder(),before=new Store(dir)
    before.patchSession('chat',{cwd:'/work'})
    fixture({chat:{}},before).alerts.asked('chat')
    expect(fixture({chat:{}},before).alerts.shows('chat','Pause réserve : reprise automatique prévue','progress')).toBe(false)
    before.flush()
    const t=fixture({chat:{}},new Store(dir))
    expect(t.alerts.shows('chat','Reprise automatique sur Pro','progress')).toBe(false)
    expect([t.failed('chat'),t.done('chat'),t.done('chat')]).toEqual([true,true,false])
  })
  it('starts quiet but keeps errors and decisions when nothing was ever saved or the state cannot be read',()=>{
    for(const content of [undefined,'{broken']) {
      const dir=folder()
      if(content)writeFileSync(join(dir,'state.json'),content)
      const t=fixture({chat:{}},new Store(dir))
      expect([t.done('chat'),t.failed('chat')]).toEqual([false,true])
      expect(t.alerts.shows('chat',doneText('[ATTENTION] Which account?'),'result')).toBe(true)
    }
  })
  it('ignores a damaged mark',()=>{
    const store=new Store(folder())
    for(const asked of [null,5,{},{at:'soon'}]){store.patchSession('chat',{asked:asked as never});expect(fixture({chat:{}},store).done('chat')).toBe(false)}
  })
  it('keeps only a valid notification choice',()=>{
    const dir=folder(),store=new Store(dir)
    store.patchPrefs({notifications:'all'});store.flush()
    expect(new Store(dir).state.prefs.notifications).toBe('all')
    store.patchPrefs({notifications:'loud' as never});store.flush()
    expect(new Store(dir).state.prefs.notifications).toBeUndefined()
  })
})

describe('Every way the user can act on a conversation',()=>{
  const source=readFileSync(join(__dirname,'../src/main/index.ts'),'utf8')
  const calls=(name:string)=>source.split('\n').filter(line=>line.includes(`engines.${name}(`))
  it('marks it as asked, on the Mac and on the iPhone',()=>{
    const user=calls('send').filter(line=>/'phone'|interactive===true/.test(line))
    expect(user).toHaveLength(2)
    for(const line of [...user,...calls('continueOn')])expect(line).toContain('alerts.during(id')
    expect(calls('respond')).toHaveLength(2)
    for(const line of calls('respond'))expect(line).toMatch(/engines\.respond\(.*\); alerts\.asked\(id\)/)
    expect(source.match(/alerts\.opened\(id, \(\) => engines\.start\(/g)).toHaveLength(2)
    expect(source.match(/recovery!\.resume\(target,\{byUser:/g)).toHaveLength(2)
    expect(source).toContain('byUser && !engines.listed(id)?.coordinatorId?alerts.during(id,send):send()')
    expect(source).toMatch(/alerts\.during\(checked, async \(\) => limitManager\?\.override/)
    expect(source).toContain('alerts.during(target,resume)')
  })
  it('sends what the user asked for to the iPhone too, whatever the notification choice',()=>{
    expect(source).toContain("isDecision(body) ? 'attention' : kind, important || chosen)")
  })
  it('forgets it on both Stop buttons and on a Stop by voice, and never on an agent’s message',()=>{
    expect(calls('interrupt')).toHaveLength(3)
    for(const line of calls('interrupt'))expect(line).toContain('alerts.cancel(id)')
    for(const line of calls('send').filter(line=>!/'phone'|interactive===true/.test(line)))expect(line).not.toContain('alerts.')
  })
})
