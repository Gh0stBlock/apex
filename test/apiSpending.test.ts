import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it} from 'vitest'
import {apiSpendEntry,emptyApiSpending,initialApiSpending,replaceApiSpend,savedApiSpending,spendingWeek,weekStartTime,weeklyApiSpending} from '../src/shared/apiSpending'
import {sumTokens,tokenWithModel,type TokenUsage} from '../src/shared/tokenUsage'
import type {Account} from '../src/shared/types'
import {Store} from '../src/main/store'
import {Accounts} from '../src/main/accounts'

const id='ab-11111111-1111-4111-8111-111111111111',other='ab-22222222-2222-4222-8222-222222222222',model='abliterated-model-large-flash'
const account=(accountId=id):Account=>({id:accountId,provider:'abliteration',label:'API fixture',letter:'A',color:'#000',kind:'profile',configDir:'/fixture',loggedIn:true})
const counts=(input=0,output=0,cacheRead=0,cacheWrite=0):TokenUsage=>({input,output,cacheRead,cacheWrite,total:input+output+cacheRead+cacheWrite})
const usage=(input=1e6,output=0,cacheRead=0,cacheWrite=0)=>tokenWithModel(counts(input,output,cacheRead,cacheWrite),`${model}[1m]`)
const now=new Date(2026,9,24,12).getTime()
const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})

it('uses a local Monday calendar week across Sunday, year and DST boundaries',()=>{
  expect(spendingWeek(new Date(2026,9,25,23,59).getTime())).toBe('2026-10-19')
  expect(spendingWeek(new Date(2026,9,26,0,0).getTime())).toBe('2026-10-26')
  expect(spendingWeek(new Date(2027,0,1,12).getTime())).toBe('2026-12-28')
  expect(spendingWeek(new Date(2026,2,8,23,59).getTime())).toBe('2026-03-02')
  expect(spendingWeek(new Date(2026,2,9,0,0).getTime())).toBe('2026-03-09')
  expect(new Date(weekStartTime('2026-03-09')).getHours()).toBe(0)
})
it('prices all four API token categories without repricing them as the next selected model',()=>{
  expect(apiSpendEntry(id,now,usage(1e6,1e6,1e6,1e6),'abliterated-model-large-v2')).toMatchObject({amountUsd:4.1,unpricedTokens:0,partial:false})
  expect(apiSpendEntry(id,now,counts(1e6,1e6),'abliterated-model-large-v2')).toMatchObject({amountUsd:8,unpricedTokens:0,partial:false})
  expect(apiSpendEntry(id,now,tokenWithModel(counts(1e6,1e6,1e6,1e6),'abliterated-model-large-flash-v2'))).toMatchObject({amountUsd:4.1,unpricedTokens:0,partial:false})
})
it('never charges native subscription tokens or invents an unknown API price',()=>{
  const mixed=sumTokens([usage(),tokenWithModel(counts(2e6),'claude-opus-5-5'),tokenWithModel(counts(1e6),'gemini-4-neon'),tokenWithModel(counts(3e6),'abliterated-future')])!
  expect(apiSpendEntry(id,now,mixed,model)).toMatchObject({amountUsd:1,unpricedTokens:6e6,partial:true})
  expect(apiSpendEntry(id,now,tokenWithModel(counts(1e6),'claude-opus-5-5'),model)).toMatchObject({amountUsd:0,unpricedTokens:1e6,partial:true})
  expect(apiSpendEntry(id,now,tokenWithModel(counts(1e6),'gemini-4-neon'),model)).toMatchObject({amountUsd:0,unpricedTokens:1e6,partial:true})
})
it('rejects inconsistent and invalid counters including valid model rows inside invalid totals',()=>{
  for(const bad of [{...usage(),total:1},{...usage(),input:-1},{...usage(),input:NaN},{...usage(),byModel:{[model]:counts(2e6)}}]) {
    expect(apiSpendEntry(id,now,bad)).toMatchObject({amountUsd:0,partial:true})
  }
})
it('replaces partial/final prompt estimates once and keeps independent account/week totals',()=>{
  const state=emptyApiSpending(),first=apiSpendEntry(id,now,{...usage(),partial:true}),final=apiSpendEntry(id,now,usage(2e6))
  replaceApiSpend(state,undefined,first);replaceApiSpend(state,first,final);replaceApiSpend(state,final,final)
  replaceApiSpend(state,undefined,apiSpendEntry(other,now,usage(3e6)))
  replaceApiSpend(state,undefined,apiSpendEntry(id,new Date(2026,9,26).getTime(),usage(4e6)))
  expect(weeklyApiSpending(state,id,now)).toMatchObject({amountUsd:2,partial:true,estimated:true})
  expect(weeklyApiSpending(state,other,now).amountUsd).toBe(3)
  expect(weeklyApiSpending(state,id,new Date(2026,9,26).getTime()).amountUsd).toBe(4)
})
it('backfills only attributable numeric API counters, deduplicates copies and excludes native history',()=>{
  const sessions={original:{accountId:id,createdAt:now-1000,tokenUsageByPrompt:{p:usage(),native:tokenWithModel(counts(1e6),'claude-opus-5-5')}},copy:{accountId:id,createdAt:now,tokenUsageByPrompt:{p:usage()}}}
  const state=initialApiSpending([account()],sessions,now)
  expect(weeklyApiSpending(state,id,now)).toMatchObject({amountUsd:1,partial:false})
  expect(sessions.original).toHaveProperty('apiSpendByPrompt.p')
  expect(JSON.stringify(state)).not.toContain('claude-opus')
})
it('marks ambiguous legacy dates, accounts, forks and handovers partial instead of guessing their bill',()=>{
  for(const session of [
    {accountId:id,createdAt:weekStartTime(spendingWeek(now))-1},
    {accountId:id,createdAt:now,forkOf:'original'},
    {accountId:id,createdAt:now,nativeSegments:[{provider:'abliteration',accountId:other}]}
  ]) {
    const state=initialApiSpending([account()],{s:{...session,tokenUsageByPrompt:{p:usage()}}},now)
    expect(weeklyApiSpending(state,id,now)).toMatchObject({amountUsd:0,partial:true})
  }
  const state=initialApiSpending([account(),account(other)],{s:{accountId:id,createdAt:now,tokenUsageByPrompt:{p:usage()}}},now)
  expect(weeklyApiSpending(state,id,now)).toMatchObject({amountUsd:0,partial:true})
  const unknown=initialApiSpending([account()],{s:{accountId:id,createdAt:now,tokenUsageByPrompt:{p:tokenWithModel(counts(100),'abliterated-future')}}},now)
  expect(weeklyApiSpending(unknown,id,now)).toMatchObject({amountUsd:0,unpricedTokens:100,partial:true})
})
it('bounds retained weeks and validates persisted amounts and calendar keys',()=>{
  const state=emptyApiSpending()
  for(let i=0;i<20;i++)replaceApiSpend(state,undefined,apiSpendEntry(id,new Date(2026,0,5+i*7,12).getTime(),usage()))
  expect(Object.keys(state.accounts[id])).toHaveLength(16)
  state.accounts[id]['2026-99-99']={amountUsd:1,unpricedTokens:0,partial:false,updatedAt:now}
  state.accounts[id]['2026-01-06']={amountUsd:1,unpricedTokens:0,partial:false,updatedAt:now}
  state.accounts[id]['2026-10-19']={amountUsd:NaN,unpricedTokens:0,partial:false,updatedAt:now}
  const saved=savedApiSpending(state)!
  expect(saved.accounts[id]['2026-99-99']).toBeUndefined();expect(saved.accounts[id]['2026-01-06']).toBeUndefined();expect(saved.accounts[id]['2026-10-19']).toBeUndefined()
  expect(savedApiSpending({version:2,accounts:{}})).toBeUndefined()
})
it('migrates once, preserves prompt dates on correction and persists totals across restarts and archival',()=>{
  const dir=mkdtempSync(join(tmpdir(),'apex-spending-'));dirs.push(dir)
  const first=new Store(dir);first.state.accounts=[account()]
  const current=Date.now()
  first.patchSession('s',{accountId:id,provider:'abliteration',createdAt:current,tokenUsageByPrompt:{p:usage()}});first.flush()
  const store=new Store(dir)
  expect(weeklyApiSpending(store.state.apiSpending,id,current).amountUsd).toBe(1)
  store.recordTokenUsage('s','p',usage(2e6),{accountId:id,model,at:current+7*86400000})
  store.recordTokenUsage('s','p',usage(2e6),{accountId:id,model,at:current+7*86400000})
  store.patchSession('s',{archived:true,deleted:true});store.flush()
  const reloaded=new Store(dir)
  expect(weeklyApiSpending(reloaded.state.apiSpending,id,current).amountUsd).toBe(2)
  expect(weeklyApiSpending(reloaded.state.apiSpending,id,current+7*86400000).amountUsd).toBe(0)
  expect(reloaded.session('s').apiSpendByPrompt?.p.at).toBe(current)
})
it('projects Apex estimates independently of provider balance and lifetime spending',()=>{
  const dir=mkdtempSync(join(tmpdir(),'apex-spending-'));dirs.push(dir)
  const store=new Store(dir);store.state.accounts=[{...account(),apiBalance:{availableUsd:101,usageUsd:500,updatedAt:Date.now()}}]
  store.patchSession('s',{accountId:id,provider:'abliteration',createdAt:Date.now()})
  store.recordTokenUsage('s','p',usage(),{accountId:id,model})
  const view=new Accounts(store,()=>undefined).views()[0]
  expect(view.apiSpending).toMatchObject({amountUsd:1,estimated:true})
  expect(view.apiBalance).toMatchObject({availableUsd:101,usageUsd:500})
  expect(store.account(id)?.apiSpending).toBeUndefined();store.flush()
})
it('tracks weekly estimated spend for xAI Grok API accounts without pricing subscription Grok accounts',()=>{
  const grokApiId='gr-33333333-3333-4333-8333-333333333333'
  const grokUsage=tokenWithModel(counts(500000,250000,200000),'grok-4.6')
  // 500k input @ $2 = $1.00, 250k output @ $6 = $1.50, 200k cacheRead @ $0.50 = $0.10 -> $2.60
  expect(apiSpendEntry(grokApiId,now,grokUsage,'grok-4.6','xai')).toMatchObject({amountUsd:2.6,unpricedTokens:0,partial:false})
  const dir=mkdtempSync(join(tmpdir(),'apex-spending-grok-'));dirs.push(dir)
  const store=new Store(dir)
  store.state.accounts=[{id:grokApiId,provider:'grok-api',label:'Grok API',letter:'X',color:'#111',kind:'profile',configDir:'/fixture',loggedIn:true}]
  const current=Date.now()
  store.patchSession('g1',{accountId:grokApiId,provider:'grok-api',createdAt:current})
  store.recordTokenUsage('g1','p1',grokUsage,{accountId:grokApiId,model:'grok-4.6',at:current})
  expect(weeklyApiSpending(store.state.apiSpending,grokApiId,current).amountUsd).toBeCloseTo(2.6,8)
  store.flush()
})
