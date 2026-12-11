import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it,vi} from 'vitest'
import {QuotaResumes} from '../src/main/quotaResumes'
import {Store} from '../src/main/store'
import type {SessionSummary} from '../src/shared/types'

const cleanup:(()=>void)[]=[]
afterEach(()=>{for(const fn of cleanup.splice(0).reverse())fn();vi.useRealTimers()})
function fixture(){
  vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-19T12:00:00Z'))
  const dir=mkdtempSync(join(tmpdir(),'apex-quota-'))
  cleanup.push(()=>rmSync(dir,{recursive:true,force:true}))
  const store=new Store(dir),now=Date.now(),reset=now+60000
  store.state.accounts=[{id:'google',provider:'antigravity',kind:'profile',letter:'G',color:'#000',configDir:null,label:'Google',loggedIn:true},
    {id:'claude',kind:'profile',label:'Claude',configDir:'/mock',letter:'C',color:'#000',loggedIn:true,usage:{
      status:'allowed',updatedAt:now,sevenDay:{utilization:.25,resetsAt:reset/1000+86400},scoped:[{label:'Fable',utilization:1,resetsAt:reset/1000}]}}]
  const target:SessionSummary={id:'target',title:'Target',cwd:dir,accountId:'claude',model:'fable',pinned:false,archived:false,status:'idle',lastActivityAt:1,heldElsewhere:false,source:'relais',hasTranscript:true}
  const source={...target,id:'source',accountId:'google',provider:'antigravity' as const,model:'gemini-4-neon'}
  let latestUser='original',pending=false
  const send=vi.fn(async(_id:string,_text:string,valid:()=>boolean)=>{expect(valid()).toBe(true)})
  const refresh=vi.fn(async()=>{const a=store.account('claude')!;a.usage={status:'allowed',updatedAt:Date.now(),sevenDay:{utilization:.27,resetsAt:reset/1000+86400},scoped:[{label:'Fable',utilization:0,resetsAt:reset/1000+86400}]}})
  let steer=true
  const deps={store,summary:(id:string)=>id==='source'?source:id==='target'?target:undefined,lastUser:async()=>latestUser,pending:()=>pending,refresh,send,maySteer:()=>steer}
  let service=new QuotaResumes(deps);service.start()
  cleanup.push(()=>{service.dispose();store.flush()})
  const input={target_id:'target',request_id:'resume-123'}
  const request=(action='schedule')=>service.request('source',{...input,action},()=>true)
  return {store,source,target,send,refresh,reset,input,request,forbid:()=>{steer=false},get service(){return service},newUser:()=>{latestUser='later'},waitApproval:()=>{pending=true},
    restart:()=>{service.dispose();const restored=new Store(dir);store.state=restored.state;service=new QuotaResumes(deps);service.start()}}
}
it('coalesces concurrent schedules, survives reopening and submits once after a fresh reading',async()=>{
  const t=fixture()
  const [first,second]=await Promise.all([t.request(),t.request()])
  expect(first).toEqual(second);expect(first.state).toBe('scheduled');expect(t.send).not.toHaveBeenCalled()
  t.restart()
  await vi.advanceTimersByTimeAsync(60000)
  expect(t.refresh).toHaveBeenCalledTimes(1);expect(t.send).toHaveBeenCalledTimes(1)
  expect((await t.request('status')).state).toBe('submitted')
  t.restart();await t.request();await vi.advanceTimersByTimeAsync(9e5)
  expect(t.send).toHaveBeenCalledTimes(1)
})
it('waits for a provider extension and for a fresh reading without sending at the old deadline',async()=>{
  const t=fixture();await t.request()
  t.refresh.mockResolvedValueOnce(undefined).mockImplementationOnce(async()=>{
    Object.assign(t.store.account('claude')!.usage!,{updatedAt:Date.now(),scoped:[{label:'Fable',utilization:1,resetsAt:Date.now()/1000+90}]})
  })
  await vi.advanceTimersByTimeAsync(60000)
  expect((await t.request('status')).state).toBe('scheduled')
  await vi.advanceTimersByTimeAsync(300000)
  expect((await t.request('status')).nextCheckAt).toBe(new Date(Date.now()+90000).toISOString())
  expect(t.send).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(90000)
  expect(t.send).toHaveBeenCalledTimes(1)
})
it.each(['change model','sign out','archived','approval','new message','running','changed account identity'] as const)('skips an inapplicable continuation: %s',async(change)=>{
  const t=fixture();await t.request()
  if(change==='change model')t.target.model='sonnet'
  if(change==='sign out')t.store.account('google')!.loggedIn=false
  if(change==='archived')t.target.archived=true
  if(change==='approval')t.waitApproval()
  if(change==='new message')t.newUser()
  if(change==='running')t.target.status='running'
  if(change==='changed account identity')t.store.account('claude')!.accountUuid='new-login'
  await vi.advanceTimersByTimeAsync(60000)
  expect(t.send).not.toHaveBeenCalled();expect(Object.values(t.store.state.quotaResumes!)[0].state).toBe('skipped')
})
it('cancels a scheduled continuation while the quota check is still pending',async()=>{
  const t=fixture();await t.request()
  let release!:()=>void
  t.refresh.mockImplementationOnce(()=>new Promise<void>(resolve=>{release=resolve}))
  vi.setSystemTime(t.reset);const checking=t.service.runDue()
  await t.request('cancel');release();await checking
  expect((await t.request('status')).state).toBe('cancelled');expect(t.send).not.toHaveBeenCalled()
})
it('keeps ambiguous sends for review across process restarts',async()=>{
  const t=fixture();await t.request()
  t.send.mockRejectedValueOnce(Error('lost after write'))
  await vi.advanceTimersByTimeAsync(60000);expect((await t.request()).state).toBe('unconfirmed')
  const row=Object.values(t.store.state.quotaResumes!)[0];row.state='dispatching';t.store.flush();t.restart()
  expect((await t.request()).state).toBe('unconfirmed');expect(t.send).toHaveBeenCalledTimes(1)
})
it('rejects an invented reset and a revoked source before recording anything',async()=>{
  const t=fixture()
  await expect(t.service.request('source',t.input,()=>false)).rejects.toThrow()
  t.target.model='sonnet';await expect(t.request()).rejects.toThrow('Aucune limite')
  expect(t.service.forTarget('target')).toEqual([])
})

it('refuses to schedule or deliver a resume on a looser or locked target (rank and lock rule)',async()=>{
  const t=fixture()
  expect((await t.request()).state).toBe('scheduled')
  t.forbid()
  await expect(t.service.request('source',{target_id:'target',request_id:'resume-456'},()=>true)).rejects.toThrow('garde-fous')
  await vi.advanceTimersByTimeAsync(9e5)
  expect(t.send).not.toHaveBeenCalled()
})
