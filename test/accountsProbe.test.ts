import {expect,it,vi} from 'vitest'
import {Accounts} from '../src/main/accounts'
import type {Account} from '../src/shared/types'

const state=vi.hoisted(()=>({instances:[] as any[],initialize:undefined as undefined|Promise<any>}))
vi.mock('../src/main/env',()=>({claudeBin:async()=>'/fixture/claude',claudeHome:()=>'/fixture/home',dataDir:()=>'/fixture',childEnv:async()=>({}),cliGlobalConfigPath:()=>'/fixture/no-config'}))
vi.mock('../src/main/cloudSelections',()=>({readCloudSelections:()=>({}),applyCloudSelections:(accounts:Account[])=>accounts}))
vi.mock('../src/main/claudeProcess',()=>({ClaudeProcess:class {
  start=vi.fn();stop=vi.fn(async()=>{})
  request=vi.fn(async(method:string)=>method==='initialize'?state.initialize:{rate_limits:{five_hour:{utilization:75}}})
  constructor(){state.instances.push(this)}
}}))

it.each(['cancel','identity','dispose'])('does not apply a delayed native probe after %s',async change=>{
  let account:Account={id:'fixture',label:'Fixture',letter:'F',color:'#000',kind:'cli',configDir:null,loggedIn:true,email:'old@example.com',orgId:'org-fixture'}
  const patch=vi.fn((_id:string,value:Partial<Account>)=>{account={...account,...value};return account})
  const store={state:{accounts:[account]},account:()=>account,patchAccount:patch}
  const service=new Accounts(store as any,()=>{})
  let finish!:(value:any)=>void
  state.initialize=new Promise(resolve=>{finish=resolve});state.instances=[]
  const running=service.probe(account.id)
  await vi.waitFor(()=>expect(state.instances).toHaveLength(1))
  const probe=state.instances[0]
  if(change==='cancel')service.cancelLogin(account.id)
  else if(change==='identity')account={...account,email:'new@example.com'}
  else service.dispose()
  finish({account:{email:'old@example.com'},models:[{value:'old-model'}]})
  await running
  expect(account.models).toBeUndefined();expect(account.usage).toBeUndefined();expect(account.fastMode).toBeUndefined()
  expect(probe.stop).toHaveBeenCalled()
  service.dispose()
})

it('reuses a running engine for usage between full probes, falls back on failure, and honors force',async()=>{
  let account:Account={id:'fixture',label:'Fixture',letter:'F',color:'#000',kind:'cli',configDir:null,loggedIn:true,email:'old@example.com',orgId:'org-fixture'}
  const patch=vi.fn((_id:string,value:Partial<Account>)=>{account={...account,...value};return account})
  const store={state:{accounts:[account]},account:()=>account,patchAccount:patch}
  const service=new Accounts(store as any,()=>{})
  state.initialize=Promise.resolve({account:{email:'old@example.com'},models:[{value:'opus'}]})
  state.instances=[]
  // First probe is cold: spawns a full probe so models and fast mode are read.
  await service.probe(account.id)
  expect(state.instances).toHaveLength(1)
  expect(account.usage?.fiveHour?.utilization).toBe(0.75)

  // Second probe within 30 min reads from the running engine without spawning a new process.
  const runningUsage=vi.fn(async()=>({rate_limits:{five_hour:{utilization:42}}}))
  service.runningUsage=runningUsage
  await service.probe(account.id)
  expect(runningUsage).toHaveBeenCalledTimes(1)
  expect(state.instances).toHaveLength(1)
  expect(account.usage?.fiveHour?.utilization).toBe(0.42)

  // Forced probe still spawns a full probe.
  await service.probe(account.id,true)
  expect(state.instances).toHaveLength(2)

  // Failed running-engine read falls back to spawning a probe.
  service.runningUsage=vi.fn(async()=>{throw new Error('closed')})
  await service.probe(account.id)
  expect(state.instances).toHaveLength(3)

  // Identity change during running-engine read drops the stale usage without spawning a replacement.
  let finishRunning!:(value:Record<string,unknown>)=>void
  service.runningUsage=vi.fn(()=>new Promise<Record<string,unknown>>(resolve=>{finishRunning=resolve}))
  const pending=service.probe(account.id)
  account={...account,email:'switched@example.com'}
  finishRunning({rate_limits:{five_hour:{utilization:99}}})
  await pending
  expect(account.usage?.fiveHour?.utilization).toBe(0.75)
  expect(state.instances).toHaveLength(3)
  service.dispose()
})

it('refreshAllUsage respects due() for read accounts while always reading cold ones',async()=>{
  const now=Date.now()
  const cold:Account={id:'cold',label:'Cold',letter:'C',color:'#000',kind:'cli',configDir:null,loggedIn:true,email:'c@example.com'}
  const warm:Account={id:'warm',label:'Warm',letter:'W',color:'#000',kind:'cli',configDir:null,loggedIn:true,email:'w@example.com',usage:{status:'allowed',updatedAt:now-120_000,fiveHour:{utilization:0.1,resetsAt:Math.floor((now+3_600_000)/1000)}}}
  const list=[cold,warm]
  const store={state:{accounts:list},account:(id:string)=>list.find(a=>a.id===id),patchAccount:(id:string,patch:Partial<Account>)=>{const a=list.find(x=>x.id===id)!;Object.assign(a,patch);return a}}
  const service=new Accounts(store as any,()=>{})
  const probed:string[]=[]
  service.refreshUsage=vi.fn(async(id:string)=>{probed.push(id)})
  await service.refreshAllUsage(false,a=>a.id!=='warm')
  expect(probed).toEqual(['cold'])
  service.dispose()
})
