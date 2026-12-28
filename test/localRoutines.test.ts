import {mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {launchdJobs,launchdSchedule} from '../src/main/launchdJobs'
import {QuotaHeldError} from '../src/main/limitManager'
import {LocalRoutines,type RoutineInput} from '../src/main/localRoutines'
import {dueSlot,nextSlot,parseSchedule,routineVerdict,routinesNeedingUser,scheduleText,withoutRoutineReceipt,type LocalRoutine} from '../src/shared/localRoutines'
import type {Item,SessionSummary} from '../src/shared/types'
import type {RecoveryReasonCode,RecoveryRecord} from '../src/shared/recovery'

const MINUTE=60_000,HOUR=60*MINUTE
const zone=process.env.TZ
const cleanup:(()=>void)[]=[]
beforeEach(()=>{process.env.TZ='Europe/Paris'})
afterEach(()=>{for(const fn of cleanup.splice(0).reverse())fn();if(zone===undefined)delete process.env.TZ;else process.env.TZ=zone})
const at=(text:string)=>new Date(text).getTime()

function fixture(start='2026-12-23T14:00:00+01:00') {
  const dir=mkdtempSync(join(tmpdir(),'apex-routines-')),path=join(dir,'routines.json')
  cleanup.push(()=>rmSync(dir,{recursive:true,force:true}))
  const state={now:at(start),alive:true,online:true,recoveryBusy:false,locked:false,api:false,rank:4,held:false,reserved:false,
    phase:undefined as RecoveryRecord['phase']|undefined,unavailable:undefined as RecoveryReasonCode|undefined}
  const conversations=new Map<string,{summary:SessionSummary;items:Item[]}>()
  const conversation=(id:string)=>{
    let found=conversations.get(id)
    if(!found){found={summary:{id,title:id,cwd:'/',accountId:'a',pinned:false,archived:false,lastActivityAt:1,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false},items:[]};conversations.set(id,found)}
    return found
  }
  const reply=(id:string,text:string)=>{const target=conversation(id);target.items.push({kind:'text',id:`t${target.items.length}`,text});target.summary.lastActivityAt++;target.summary.status='idle'}
  const send=vi.fn(async(id:string,text:string,valid:()=>boolean)=>{
    if(!valid())throw Error('Envoi annulé.')
    const target=conversation(id);target.items.push({kind:'user',id:`u${target.items.length}`,text});target.summary.status='running'
  })
  const notify=vi.fn<(id:string,title:string,body:string)=>void>(),resumeRecovery=vi.fn(async()=>{state.phase=undefined})
  const items=vi.fn(async(id:string)=>conversation(id).items)
  const make=()=>new LocalRoutines({path,english:()=>true,summary:id=>conversations.get(id)?.summary,deleted:()=>false,locked:()=>state.locked,apiBilled:()=>state.api,
    rank:()=>state.rank,held:()=>state.held,unavailable:()=>state.unavailable?{code:state.unavailable}:undefined,reserved:()=>state.reserved,online:()=>state.online,items,send,
    recoveryPhase:()=>state.phase,recoveryBusy:()=>state.recoveryBusy,resumeRecovery,launch:()=>[],notify,changed:()=>undefined,alive:()=>state.alive,now:()=>state.now})
  let service=make()
  const input=(patch:Partial<RoutineInput>={}):RoutineInput=>({name:'Health check',targetId:'desk',prompt:'Check the desk.',...('at' in patch?{}:{cron:'0 15 * * *'}),...patch})
  const t={state,path,dir,send,notify,resumeRecovery,items,conversation,reply,input,
    get service(){return service},
    set:(patch:Partial<RoutineInput>={})=>{conversation(patch.targetId ?? 'desk');return service.set(input(patch),4)},
    tick:async()=>{await service.tick();await service.settled()},
    to:async(text:string)=>{state.now=at(text);await t.tick()},
    pass:async(ms:number)=>{state.now+=ms;await t.tick()},
    code:(index=-1)=>send.mock.calls.at(index)![1].match(/ROUTINE OK ([a-f0-9]{6})/)![1],
    view:(name='Health check')=>service.view().routines.find(item=>item.name===name)!,
    restart:()=>{service=make()},
    saved:()=>JSON.parse(readFileSync(path,'utf8')).routines as LocalRoutine[]}
  return t
}

describe('schedule',()=>{
  const cron=(text:string,after=0):LocalRoutine=>({id:'r',name:'r',targetId:'t',prompt:'p',cron:text,enabled:true,after,rank:4,runs:[]})
  it('accepts minutes, hours and weekdays only, at most every 15 minutes',()=>{
    for(const text of ['30 16 * * *','10 */4 * * *','0 14 * * 2,5','17 9,13,17,21 * * *','*/15 8-18 * * 1-5'])expect(()=>parseSchedule(text)).not.toThrow()
    for(const text of ['','* * * * *','*/10 * * * *','0 9 1 * *','0 9 * 12 *','60 9 * * *','0 24 * * *','0 9 * * 8','0,50 * * * *','x 9 * * *','0 9 * *'])expect(()=>parseSchedule(text),text).toThrow()
  })
  it('runs once on each clock-change day',()=>{
    for(const [day,slot] of [['2027-03-28','2027-03-28T03:40:00+02:00'],['2027-10-31','2027-10-31T02:40:00+02:00']]) {
      const before=at(`${day}T00:30:00+0${day==='2027-03-28'?1:2}:00`),seen=new Set<number>()
      let after=before
      for(let now=before;now<before+23*HOUR;now+=MINUTE){const due=dueSlot(cron('40 2 * * *',after),now);if(due!==undefined){seen.add(due);after=due}}
      expect([...seen]).toEqual([at(slot)])
    }
  })
  it('keeps only the latest missed slot, and finds the next one across a week',()=>{
    expect(dueSlot(cron('0 */2 * * *',at('2026-12-20T00:00:00+01:00')),at('2026-12-23T15:30:00+01:00'))).toBe(at('2026-12-23T14:00:00+01:00'))
    expect(nextSlot(cron('0 14 * * 3'),at('2026-12-23T14:00:00+01:00'))).toBe(at('2026-12-30T14:00:00+01:00'))
    expect(nextSlot({...cron('0 14 * * *'),until:at('2026-12-24T00:00:00+01:00')},at('2026-12-23T14:00:00+01:00'))).toBeUndefined()
  })
  it('says the schedule in words',()=>{
    expect(scheduleText({cron:'10 */4 * * *'},true)).toBe('Every 4 h at :10')
    expect(scheduleText({cron:'0 14 * * 2,5'},true)).toBe('Tue, Fri at 14:00')
    expect(scheduleText({cron:'30 16 * * *'},false)).toBe('Tous les jours à 16:30')
    expect(scheduleText({cron:'*/15 8-18 * * 1-5'},true)).toBe('*/15 8-18 * * 1-5')
  })
})

describe('verdict',()=>{
  it('accepts only the code of this run, in the assistant’s own text',()=>{
    const text=(value:string):Item[]=>[{kind:'text',id:'1',text:value}]
    expect(routineVerdict(text('Done.\n**ROUTINE OK abc123**'),'abc123')).toEqual({ok:true})
    expect(routineVerdict(text('ROUTINE KO abc123: no data'),'abc123')).toEqual({ok:false,note:'no data'})
    expect(routineVerdict(text('ROUTINE KO abc123: retry\nROUTINE OK abc123'),'abc123')).toEqual({ok:true})
    expect(routineVerdict(text('ROUTINE OK ffffff'),'abc123')).toBeUndefined()
    expect(routineVerdict(text('Build started. I will finish with "ROUTINE OK abc123" once it passes.'),'abc123')).toBeUndefined()
    expect(routineVerdict(text('> « ROUTINE OK abc123 »'),'abc123')).toEqual({ok:true})
    expect(routineVerdict([{kind:'user',id:'1',text:'ROUTINE OK abc123'}],'abc123')).toBeUndefined()
  })
  it('hides the receipt from the reader, never a failure or a sentence that quotes it',()=>{
    expect(withoutRoutineReceipt('Two alerts sorted.\n\nROUTINE OK abc123')).toBe('Two alerts sorted.')
    expect(withoutRoutineReceipt('Done.\n**ROUTINE OK abc123**\n')).toBe('Done.')
    expect(withoutRoutineReceipt('ROUTINE OK abc123')).toBe('')
    for(const kept of ['ROUTINE KO abc123: no data','I will end with "ROUTINE OK abc123" once it passes.','ROUTINE OK abc123\nThen more.','ROUTINE OK later','ROUTINE OK abc123: [ATTENTION] Approve the deployment?','ROUTINE OK abc1234'])expect(withoutRoutineReceipt(kept)).toBe(kept)
  })
})

describe('clock',()=>{
  it('sends a due routine once and turns green on its own verdict only',async()=>{
    const t=fixture();t.set()
    await t.to('2026-12-23T14:59:30+01:00');expect(t.send).not.toHaveBeenCalled()
    await t.to('2026-12-23T15:00:10+01:00');expect(t.send).toHaveBeenCalledTimes(1);expect(t.view().health).toBe('running')
    t.reply('desk','ROUTINE OK 000000');await t.pass(MINUTE);expect(t.view().health).toBe('running')
    t.reply('desk',`All fine.\nROUTINE OK ${t.code()}`);await t.pass(MINUTE)
    expect(t.view()).toMatchObject({health:'ok',next:at('2026-12-24T15:00:00+01:00')})
    await t.pass(HOUR);expect(t.send).toHaveBeenCalledTimes(1);expect(t.notify).not.toHaveBeenCalled()
  })
  it('is not blocked by background work, but waits for a turn, a permission or a quota pause',async()=>{
    const t=fixture();t.set();const {summary}=t.conversation('desk')
    summary.background={count:1,tasks:[]};t.state.unavailable='already_active'
    summary.status='running';await t.to('2026-12-23T15:00:10+01:00')
    summary.status='idle';t.state.held=true;await t.tick()
    t.state.held=false;summary.limit={accountId:'a',autoResume:true};await t.tick()
    summary.limit={accountId:'a',resetsAt:t.state.now/1000+60};await t.tick()
    expect(t.send).not.toHaveBeenCalled();expect(t.view()).toMatchObject({health:'waiting'})
    await t.pass(2*MINUTE);expect(t.send).toHaveBeenCalledTimes(1)
  })
  it('sends one routine at a time per conversation, one-shots first',async()=>{
    const t=fixture();t.set();t.set({name:'Audit',cron:'5 15 * * *'});t.set({name:'Next step',at:at('2026-12-23T15:06:00+01:00')});t.set({name:'Other',targetId:'other'})
    await t.to('2026-12-23T15:10:00+01:00')
    expect(t.send.mock.calls.map(call=>[call[0],call[1].split('\n')[0]])).toEqual([['desk','[Apex routine: Next step]'],['other','[Apex routine: Other]']])
    t.reply('desk',`ROUTINE OK ${t.code(0)}`);await t.pass(MINUTE)
    expect(t.send.mock.calls.at(-1)![1]).toContain('Health check')
  })
  it('keeps its slot when the quota closes during its own send',async()=>{
    const t=fixture();t.set()
    t.send.mockImplementationOnce(async()=>{t.state.reserved=true;throw new QuotaHeldError()})
    await t.to('2026-12-23T15:00:30+01:00')
    expect(t.view()).toMatchObject({health:'new'});expect(t.saved()[0].runs).toEqual([])
    await t.pass(10*MINUTE);expect(t.send).toHaveBeenCalledTimes(1)
    t.state.reserved=false;await t.pass(MINUTE)
    expect(t.send).toHaveBeenCalledTimes(2);expect(t.saved()[0].runs).toHaveLength(1)
  })
  it.each(['the user','the agent'])('does not send a prompt still being prepared when %s switches the routine off',async who=>{
    const t=fixture();t.set()
    let ready=()=>{}
    const prepared=new Promise<void>(resolve=>{ready=resolve}),send=t.send.getMockImplementation()!
    t.send.mockImplementationOnce(async(id,text,valid)=>{await prepared;return send(id,text,valid)})
    t.state.now=at('2026-12-23T15:00:30+01:00');await t.service.tick()
    if(who==='the user')t.service.toggle(t.view().id,false);else t.set({enabled:false})
    ready();await t.service.settled()
    expect(t.conversation('desk').items).toEqual([]);expect(t.saved()[0]).toMatchObject({enabled:false,runs:[]})
    await t.pass(HOUR);expect(t.view().health).toBe('off');expect(t.notify).not.toHaveBeenCalled()
    // Back on: from its next slot, the cancelled one is not caught up.
    t.service.toggle(t.view().id,true);await t.pass(MINUTE);expect(t.send).toHaveBeenCalledTimes(1)
    await t.to('2026-12-24T15:00:30+01:00');expect(t.send).toHaveBeenCalledTimes(2);expect(t.conversation('desk').items).toHaveLength(1)
  })
  it('still runs now while switched off, and never repeats a prompt that had already arrived',async()=>{
    const t=fixture();t.set();const {id}=t.view()
    t.service.toggle(id,false);t.service.runNow(id);await t.service.settled()
    expect(t.conversation('desk').items).toHaveLength(1)
    t.reply('desk',`ROUTINE OK ${t.code()}`);await t.pass(MINUTE)
    // Switched off after the engine took the prompt, its answer to Apex lost: the conversation tells.
    t.service.toggle(id,true);const send=t.send.getMockImplementation()!
    t.send.mockImplementationOnce(async(target,text,valid)=>{await send(target,text,valid);t.service.toggle(id,false);throw Error('Reply lost')})
    await t.to('2026-12-24T15:00:30+01:00');t.reply('desk',`ROUTINE OK ${t.code()}`);await t.pass(MINUTE)
    expect(t.saved()[0].runs.map(run=>run.state)).toEqual(['ok','ok']);expect(t.send).toHaveBeenCalledTimes(2);expect(t.notify).not.toHaveBeenCalled()
  })
  it('waits out a quota pause started by its own send without a false verdict',async()=>{
    const t=fixture();t.set();const {summary}=t.conversation('desk')
    t.send.mockImplementationOnce(async()=>{summary.limit={accountId:'a',autoResume:true}})
    await t.to('2026-12-23T15:00:10+01:00');await t.pass(5*HOUR);expect(t.view().health).toBe('running')
    delete summary.limit;t.reply('desk',`ROUTINE OK ${t.code()}`);await t.pass(MINUTE);expect(t.view().health).toBe('ok')
  })
  it('stays grey after one silent run, turns red and notifies after two, and accepts a late verdict',async()=>{
    const t=fixture();t.set();const {summary}=t.conversation('desk')
    await t.to('2026-12-23T15:00:10+01:00');summary.status='idle'
    await t.tick();await t.pass(14*MINUTE);expect(t.view().health).toBe('running')
    await t.pass(2*MINUTE);expect(t.view().health).toBe('unsure');expect(t.notify).not.toHaveBeenCalled()
    await t.to('2026-12-24T15:00:10+01:00');summary.status='idle';await t.tick();await t.pass(16*MINUTE)
    expect(t.view().health).toBe('bad');expect(t.notify).toHaveBeenCalledTimes(1)
    // One failed read does not lose the late verdict.
    t.items.mockRejectedValueOnce(Error('busy'));t.reply('desk',`ROUTINE OK ${t.code()}`);await t.pass(MINUTE);await t.pass(MINUTE);expect(t.view().health).toBe('ok')
  })
  it('gives background work an hour to report',async()=>{
    const t=fixture();t.set();const {summary}=t.conversation('desk')
    await t.to('2026-12-23T15:00:10+01:00');summary.status='idle';summary.background={count:2,tasks:[]}
    await t.tick();await t.pass(50*MINUTE);expect(t.view().health).toBe('running')
    t.reply('desk',`ROUTINE KO ${t.code()}: feed down`);await t.pass(MINUTE)
    expect(t.view()).toMatchObject({health:'bad',note:'feed down'});expect(t.notify).toHaveBeenCalledWith('desk',expect.any(String),'feed down')
  })
  it('turns red once a due slot has waited an hour, and records a slot its next one replaced',async()=>{
    const t=fixture();t.set({cron:'0 */2 * * *'});const {summary}=t.conversation('desk');summary.status='running'
    await t.to('2026-12-23T16:00:10+01:00');expect(t.view().health).toBe('waiting')
    await t.pass(HOUR);await t.pass(MINUTE);expect(t.view().health).toBe('bad');expect(t.notify).toHaveBeenCalledTimes(1)
    await t.to('2026-12-23T18:00:10+01:00');expect(t.view().runs).toMatchObject([{state:'ko',slot:at('2026-12-23T16:00:00+01:00')}])
    summary.status='idle';await t.tick();expect(t.send).toHaveBeenCalledTimes(1)
  })
  it.each(['locked','api','rank'] as const)('refuses at once and never switches itself off: %s',async(kind)=>{
    const t=fixture();if(kind==='rank'){t.conversation('desk');t.service.set(t.input(),1)}else{t.set();t.state[kind]=true}
    await t.to('2026-12-23T15:00:10+01:00')
    expect(t.send).not.toHaveBeenCalled();expect(t.view()).toMatchObject({health:'bad',enabled:true});expect(t.notify).toHaveBeenCalledTimes(1)
    await t.tick();expect(t.notify).toHaveBeenCalledTimes(1)
    if(kind==='rank'){t.service.toggle(t.view().id,false);t.service.toggle(t.view().id,true);await t.to('2026-12-24T15:00:10+01:00');expect(t.send).toHaveBeenCalledTimes(1)}
  })
  it('does not send offline or while every account is in its quota reserve',async()=>{
    const t=fixture();t.set();t.state.online=false;await t.to('2026-12-23T15:00:10+01:00')
    t.state.online=true;t.state.reserved=true;await t.tick();expect(t.send).not.toHaveBeenCalled();expect(t.view().health).toBe('waiting')
    t.state.reserved=false;await t.tick();expect(t.send).toHaveBeenCalledTimes(1)
  })
  it('lets Recovery continue the conversation’s interrupted work first, and goes out anyway if it cannot',async()=>{
    for(const works of [true,false]) {
      const t=fixture();t.set();t.set({name:'Other',targetId:'other'});t.state.phase='pending'
      const {summary}=t.conversation('desk');t.resumeRecovery.mockImplementation(async()=>{if(works){t.state.phase=undefined;summary.status='running'}})
      await t.to('2026-12-23T15:00:10+01:00');expect(t.resumeRecovery).toHaveBeenCalled();expect(t.send.mock.calls.filter(call=>call[0]==='desk')).toEqual([])
      await t.pass(MINUTE);summary.status='idle';await t.pass(MINUTE);expect(t.send.mock.calls.filter(call=>call[0]==='desk')).toHaveLength(1)
    }
  })
  it('is not frozen by a Recovery that never returns: another conversation runs, and the blocked one turns red',async()=>{
    const t=fixture();t.set();t.state.phase='pending';t.state.recoveryBusy=true
    await t.to('2026-12-23T15:00:10+01:00');t.state.phase=undefined;t.set({name:'Other',targetId:'other',cron:'1 15 * * *'});t.state.phase='pending'
    await t.pass(61*MINUTE);expect(t.view().health).toBe('bad');expect(t.notify).toHaveBeenCalledWith('desk',expect.any(String),expect.stringContaining('interrupted work'))
  })
  it('stays late across its next slots, with one notification until it goes out',async()=>{
    for(const cron of ['*/15 * * * *','0 * * * *']) {
      const t=fixture('2026-12-23T14:01:00+01:00');t.set({cron});t.state.unavailable='account_signed_out'
      for(let step=0;step<24*6;step++)await t.pass(10*MINUTE)
      expect(t.view().health,cron).toBe('bad');expect(t.notify,cron).toHaveBeenCalledTimes(1);expect(t.send).not.toHaveBeenCalled()
      t.state.unavailable=undefined;await t.tick();expect(t.send).toHaveBeenCalledTimes(1)
    }
  })
  it('keeps reading an open run while its own next slots pass, and records them as missed',async()=>{
    const t=fixture('2026-12-23T14:01:00+01:00');t.set({cron:'*/15 * * * *'});await t.to('2026-12-23T14:15:10+01:00')
    for(let step=0;step<5;step++)await t.pass(10*MINUTE)
    expect(t.send).toHaveBeenCalledTimes(1);expect(t.service.running('desk')).toBe(true)
    t.reply('desk',`ROUTINE KO ${t.code(0)}: database down`);await t.pass(MINUTE)
    expect(t.notify).toHaveBeenCalledWith('desk',expect.any(String),'database down');expect(t.view().runs.filter(run=>run.note?.startsWith('Not sent')).length).toBeGreaterThan(0)
  })
  it('reads a long history again only when something new is there',async()=>{
    const t=fixture();t.set();const {summary}=t.conversation('desk');await t.to('2026-12-23T15:00:10+01:00')
    summary.status='idle';for(let step=0;step<20;step++)await t.pass(30_000)
    expect(t.items).toHaveBeenCalledTimes(1)
  })
  it('keeps only frequent normal results out of notifications, once per run',async()=>{
    const t=fixture();t.set({cron:'0 */4 * * *'});t.set({name:'Daily',targetId:'daily'});expect(t.service.quiet('desk')).toBe(false)
    await t.to('2026-12-23T16:00:10+01:00')
    expect([t.service.quiet('desk'),t.service.quiet('desk'),t.service.quiet('daily')]).toEqual([true,false,false])
  })
})

describe('failed sends and restarts',()=>{
  it('sends again when the conversation proves the prompt never arrived, three times at most',async()=>{
    const t=fixture();t.set();t.send.mockRejectedValue(Error('Engine did not start.'))
    await t.to('2026-12-23T15:00:10+01:00');expect(t.view().health).not.toBe('bad')
    await t.pass(MINUTE);await t.pass(MINUTE);await t.pass(MINUTE)
    expect(t.send).toHaveBeenCalledTimes(3);expect(t.view()).toMatchObject({health:'bad',note:'Not sent: Engine did not start.'});expect(t.notify).toHaveBeenCalledTimes(1)
  })
  it('never sends again when the prompt is in the conversation, and waits until that can be checked',async()=>{
    for(const arrived of [true,false]) {
      const t=fixture();t.set();const read=t.items.getMockImplementation()!
      t.send.mockImplementationOnce(async(id,text)=>{if(arrived)t.conversation(id).items.push({kind:'user',id:'u',text});t.items.mockRejectedValue(Error('unreadable'));throw Error('unconfirmed')})
      await t.to('2026-12-23T15:00:10+01:00');await t.pass(MINUTE);await t.pass(30*MINUTE)
      expect(t.send).toHaveBeenCalledTimes(1);expect(t.view().health).toBe('running')
      t.items.mockImplementation(read);await t.pass(MINUTE);await t.pass(MINUTE);expect(t.send).toHaveBeenCalledTimes(arrived?1:2)
    }
  })
  it('reads the verdict of a run that finished before a restart',async()=>{
    const t=fixture();t.set();await t.to('2026-12-23T15:00:10+01:00');t.reply('desk',`ROUTINE OK ${t.code()}`)
    t.restart();await t.pass(MINUTE);expect(t.view().health).toBe('ok');expect(t.send).toHaveBeenCalledTimes(1);expect(t.resumeRecovery).not.toHaveBeenCalled()
  })
  it('never lets Recovery continue a run in a conversation locked or moved to API billing since',async()=>{
    for(const kind of ['locked','api'] as const) {
      const t=fixture();t.set();await t.to('2026-12-23T15:00:10+01:00');t.conversation('desk').summary.status='idle';t.state.phase='pending';t.state[kind]=true
      await t.pass(MINUTE);await t.pass(MINUTE);expect(t.resumeRecovery).not.toHaveBeenCalled()
    }
  })
  it('records a slot that waited once, never next to its own real run, and notifies the next outage',async()=>{
    const t=fixture('2026-12-23T14:01:00+01:00');t.set({cron:'0 * * * *'});const {summary}=t.conversation('desk')
    t.state.online=false;await t.to('2026-12-23T15:00:10+01:00');await t.pass(61*MINUTE);expect(t.notify).toHaveBeenCalledTimes(1)
    // Back online: the prompt arrives although the send reports an error.
    t.state.online=true;t.send.mockImplementationOnce(async(id,text)=>{t.conversation(id).items.push({kind:'user',id:'u',text});throw Error('unconfirmed')})
    await t.tick();t.reply('desk',`ROUTINE OK ${t.code()}`);await t.pass(MINUTE)
    t.state.online=false;await t.to('2026-12-23T17:00:10+01:00');await t.pass(61*MINUTE);expect(t.notify).toHaveBeenCalledTimes(2)
    const slots=t.view().runs.map(run=>run.slot);expect(new Set(slots).size).toBe(slots.length)
    // The next slot leaves only at its third try: the missed one is still listed once.
    t.state.online=true;t.send.mockRejectedValueOnce(Error('no')).mockRejectedValueOnce(Error('no'));await t.tick();await t.pass(30_000);await t.pass(30_000)
    expect(summary.status).toBe('running');expect(t.view().runs.filter(run=>run.slot===at('2026-12-23T17:00:00+01:00'))).toHaveLength(1)
  })
  it('notifies once for a send that fails at every slot, until one goes out',async()=>{
    const t=fixture('2026-12-23T14:01:00+01:00');t.set({cron:'*/15 * * * *'});t.send.mockRejectedValue(Error('Engine did not start.'))
    for(let step=0;step<6*30;step++)await t.pass(2*MINUTE)
    expect(t.view().health).toBe('bad');expect(t.notify).toHaveBeenCalledTimes(1)
  })
  it('gives up after 6 hours on a send it can never check, so the conversation’s other routines go on',async()=>{
    const t=fixture();t.set({cron:'0 15 * * *'});t.set({name:'Other',cron:'5 15 * * *'});const read=t.items.getMockImplementation()!
    t.send.mockImplementationOnce(async()=>{t.items.mockRejectedValue(Error('unreadable'));throw Error('unconfirmed')})
    await t.to('2026-12-23T15:00:10+01:00');await t.pass(6*HOUR);await t.pass(MINUTE);t.items.mockImplementation(read)
    expect(t.view()).toMatchObject({health:'bad',note:expect.stringContaining('unreadable')});expect(t.send).toHaveBeenCalledTimes(2)
  })
  it('settles a send cut by a crash from the conversation',async()=>{
    for(const arrived of [true,false]) {
      const t=fixture();t.set();await t.to('2026-12-23T15:00:10+01:00')
      const saved=t.saved();saved[0].runs[0].state='sending';writeFileSync(t.path,JSON.stringify({version:1,routines:saved}))
      const target=t.conversation('desk');target.summary.status='idle';if(!arrived)target.items.length=0
      t.restart();await t.pass(MINUTE);await t.pass(MINUTE)
      expect(t.send).toHaveBeenCalledTimes(arrived?1:2)
    }
  })
  it('continues a turn cut by a crash through Recovery, once',async()=>{
    const t=fixture();t.set();await t.to('2026-12-23T15:00:10+01:00');t.conversation('desk').summary.status='idle';t.state.phase='pending'
    t.restart();await t.pass(MINUTE);expect(t.resumeRecovery).toHaveBeenCalledTimes(1);expect(t.send).toHaveBeenCalledTimes(1)
    t.state.phase='pending';await t.pass(MINUTE);await t.pass(16*MINUTE);expect(t.resumeRecovery).toHaveBeenCalledTimes(1);expect(t.view().health).toBe('unsure')
  })
  it('catches up once after days off',async()=>{
    const t=fixture();t.set({cron:'0 */4 * * *'});t.restart();await t.to('2026-12-27T10:00:00+01:00')
    expect(t.send).toHaveBeenCalledTimes(1);expect(t.send.mock.calls[0][1]).toContain('Due 27/12/2026, 08:00, sent 27/12/2026, 10:00')
  })
})

describe('changes',()=>{
  it('never fires an old slot after an edit or a switch, and keeps a pending one on an identical set',async()=>{
    const t=fixture('2026-12-23T16:00:00+01:00');const {id}=t.set()
    t.service.toggle(id,false);t.state.now=at('2027-01-06T18:00:00+01:00');t.service.toggle(id,true);await t.tick()
    t.set({cron:'0 9 * * *'});await t.tick();expect(t.send).not.toHaveBeenCalled()
    t.conversation('desk').summary.status='running';await t.to('2027-01-07T09:00:10+01:00');t.set({cron:'0 9 * * *'})
    t.conversation('desk').summary.status='idle';await t.tick();expect(t.send).toHaveBeenCalledTimes(1)
  })
  it('leaves a routine the user switched off alone when an agent sets it again',()=>{
    const t=fixture(),{id}=t.set();t.service.toggle(id,false)
    expect(t.set({prompt:'New text.'}).enabled).toBe(false);expect(t.view().health).toBe('off');expect(t.set({enabled:true}).enabled).toBe(true)
  })
  it('keeps the next time a one-shot was given during its own run',async()=>{
    const t=fixture();t.set({name:'Next step',at:at('2026-12-23T15:00:00+01:00')});await t.to('2026-12-23T15:00:10+01:00')
    t.set({name:'Next step',at:at('2026-12-23T19:00:00+01:00')});t.reply('desk',`ROUTINE OK ${t.code()}`);await t.pass(MINUTE)
    expect(t.view('Next step')).toMatchObject({health:'ok',next:at('2026-12-23T19:00:00+01:00')})
    await t.to('2026-12-23T19:00:10+01:00');expect(t.send).toHaveBeenCalledTimes(2)
  })
  it('refuses a past date, two schedules and a routine that would never run',()=>{
    const t=fixture()
    expect(()=>t.set({at:at('2026-12-23T13:00:00+01:00')})).toThrow('déjà passée')
    expect(()=>t.set({at:at('2026-12-24T13:00:00+01:00'),cron:'0 9 * * *'})).toThrow()
    expect(()=>t.set({until:at('2026-12-23T14:30:00+01:00')})).toThrow('until');expect(t.service.view().routines).toEqual([])
  })
  it('forgets the routines of a deleted conversation only',()=>{
    const t=fixture();t.set();t.set({name:'Other',targetId:'other'});t.service.forget('desk');expect(t.saved().map(item=>item.name)).toEqual(['Other'])
  })
  it('runs now on request, counting as the slot that was waiting',async()=>{
    const t=fixture(),{id}=t.set();t.state.online=false;await t.to('2026-12-23T15:00:10+01:00');expect(()=>t.service.runNow(id)).toThrow('network')
    t.state.online=true;t.service.runNow(id);await t.service.settled();await t.tick();expect(t.send).toHaveBeenCalledTimes(1);expect(()=>t.service.runNow(id)).toThrow('already')
  })
})

describe('storage',()=>{
  it('arms a prepared routine at its first load instead of firing at once',async()=>{
    const t=fixture();t.set();const saved=t.saved();saved[0].after=0;writeFileSync(t.path,JSON.stringify({version:1,routines:saved}))
    t.restart();await t.tick();expect(t.send).not.toHaveBeenCalled();await t.to('2026-12-23T15:00:10+01:00');expect(t.send).toHaveBeenCalledTimes(1)
  })
  it.each(['{broken',JSON.stringify({version:1,routines:[{id:'x'}]})])('keeps an unreadable file aside and says so',(text)=>{
    const t=fixture();writeFileSync(t.path,text);t.restart()
    expect(t.service.view().problem).toBeTruthy();expect(routinesNeedingUser(t.service.view())).toBe(1)
    const copy=readdirSync(t.dir).find(name=>name.includes('.unreadable-'))!;expect(readFileSync(join(t.dir,copy),'utf8')).toBe(text)
  })
  it('sends nothing it could not record, and tries again',async()=>{
    const t=fixture();t.set();const text=readFileSync(t.path,'utf8');rmSync(t.dir,{recursive:true});writeFileSync(t.dir,'')
    await t.to('2026-12-23T15:00:10+01:00');expect(t.send).not.toHaveBeenCalled();expect(t.notify).toHaveBeenCalledTimes(1)
    await t.pass(61*MINUTE);expect(t.view().health).toBe('bad');expect(t.notify).toHaveBeenCalledTimes(1)
    rmSync(t.dir);await t.tick();expect(t.send).toHaveBeenCalledTimes(1);expect(text).toContain('Health check')
  })
})

describe('launchd jobs',()=>{
  it('takes the user’s names from services.json at once, and ignores a broken file or entry',()=>{
    const t=fixture(),file=join(t.dir,'services.json'),names=()=>t.service.view().names
    expect(names()).toBeUndefined()
    writeFileSync(file,JSON.stringify({services:[{label:'com.example.check',name:'Backup check'},{label:'server:watch',name:'Server watch',when:'Every 5 min'},{label:'x'},null,{name:'No label'}]}))
    expect(names()).toEqual([{label:'com.example.check',name:'Backup check'},{label:'server:watch',name:'Server watch',when:'Every 5 min'}])
    for(const text of ['{','null','{"services":{}}']){writeFileSync(file,text);expect(names()).toBeUndefined()}
  })
  it('says each schedule in words',()=>{
    expect(launchdSchedule({KeepAlive:true},true)).toBe('Always on');expect(launchdSchedule({StartInterval:45},true)).toBe('Every 45 s');expect(launchdSchedule({StartInterval:7200},false)).toBe('Toutes les 2 h')
    expect(launchdSchedule({StartInterval:900,StartCalendarInterval:{Hour:9,Minute:30}},true)).toBe('Every 15 min + 09:30');expect(launchdSchedule({StartCalendarInterval:{Weekday:0,Hour:16}},true)).toBe('Sun 16:00')
    expect(launchdSchedule({StartCalendarInterval:[{Minute:0},{Minute:30}]},true)).toBe('2 times an hour');expect(launchdSchedule({},true)).toBe('At login')
  })
  it.runIf(process.platform==='darwin')('lists the user’s own jobs without their environment, and nothing when there is no folder',async()=>{
    const home=mkdtempSync(join(tmpdir(),'apex-launchd-'));cleanup.push(()=>rmSync(home,{recursive:true,force:true}))
    expect(await launchdJobs(true,home)).toEqual([])
    mkdirSync(join(home,'Library/LaunchAgents'),{recursive:true})
    const plist=(label:string,program:string)=>writeFileSync(join(home,'Library/LaunchAgents',`${label}.plist`),`<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>${program}</string></array><key>EnvironmentVariables</key><dict><key>TOKEN</key><string>sensitive</string></dict><key>StartInterval</key><integer>600</integer></dict></plist>`)
    plist('test.apex.mine',`${home}/job.sh`);plist('test.apex.updater',`${home}/Library/Updater/run`)
    const jobs=await launchdJobs(true,home);expect(JSON.stringify(jobs)).not.toContain('sensitive')
    expect(jobs).toMatchObject([{label:'test.apex.mine',when:'Every 10 min'}])
  })
})
