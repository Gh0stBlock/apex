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
