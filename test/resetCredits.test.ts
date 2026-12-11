import {EventEmitter} from 'node:events'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it,vi} from 'vitest'
import {CodexAccounts} from '../src/main/codexAccounts'
import {CodexRejected} from '../src/main/codexRpc'
import {Store} from '../src/main/store'
import {resetCreditsFrom,usableResetCredits} from '../src/shared/resetCredits'

const NOW=Math.floor(Date.now()/1000)*1000,DAY=86400
/** Shape observed on 2026-11-10 from Codex 0.163's `account/rateLimits/read` (identifiers replaced). */
const credit=(id:string,expiresAt:number|null)=>({id,resetType:'codexRateLimits',status:'available',grantedAt:NOW/1000-9*DAY,expiresAt,title:'Full reset',description:'Thanks for using Codex! You\'ve been granted one free rate limit reset.'})
const read=(credits:unknown[]=[credit('late',NOW/1000+22*DAY),credit('soon',NOW/1000+20*DAY)],availableCount=credits.length)=>({ordinaryUsageAllowed:true,rateLimits:{primary:{usedPercent:40,windowDurationMins:10080,resetsAt:NOW/1000+3*DAY},secondary:null},rateLimitResetCredits:{availableCount,credits},rateLimitUpsell:null})

it('reads ChatGPT reset credits, soonest expiry first, and keeps them across sparse limit updates',()=>{
  const parsed=resetCreditsFrom(read(),NOW)!
  expect(parsed).toMatchObject({available:2,updatedAt:NOW});expect(parsed.credits?.map(c=>c.id)).toEqual(['late','soon'])
  expect(usableResetCredits({loggedIn:true,resetCredits:parsed},NOW)).toMatchObject({count:2,credits:[{id:'soon',title:'Full reset',expiresAt:NOW/1000+20*DAY},{id:'late'}]})
  // `account/rateLimits/updated` only carries `rateLimits`: unknown, not zero.
  expect(resetCreditsFrom({rateLimits:{primary:{usedPercent:1}}},NOW)).toBeUndefined()
  expect(resetCreditsFrom({rateLimitResetCredits:null},NOW)).toBeNull()
  expect(resetCreditsFrom({rateLimitResetCredits:{availableCount:-1}},NOW)).toBeNull()
})

it('drops expired and non-available credits, counts the ones a capped list omits, and hides them when signed out',()=>{
  const parsed=resetCreditsFrom(read([credit('gone',NOW/1000-60),credit('kept',null),{...credit('used',NOW/1000+DAY),status:'redeemed'}],5),NOW)!
  expect(parsed.credits?.map(c=>c.id)).toEqual(['gone','kept'])
  const usable=usableResetCredits({loggedIn:true,resetCredits:parsed},NOW)
  expect(usable.count).toBe(4);expect(usable.credits.map(c=>c.id)).toEqual(['kept']);expect(usable.credits[0].expiresAt).toBeUndefined()
  expect(usableResetCredits({loggedIn:false,resetCredits:parsed},NOW).count).toBe(0)
  expect(usableResetCredits({loggedIn:true,resetCredits:{available:1,updatedAt:NOW}},NOW)).toEqual({count:1,credits:[]})
})

class Server extends EventEmitter {
  alive=true
  calls:{method:string;params:any}[]=[]
  credits:unknown[]=[credit('late',NOW/1000+22*DAY),credit('soon',NOW/1000+20*DAY)]
  consume:(params:any)=>Promise<any>=async()=>({outcome:'reset'})
  async start():Promise<void>{}
  async call(method:string,params:any={}):Promise<any> {
    this.calls.push({method,params})
    if(method==='account/read')return {account:{type:'chatgpt',email:'fixture@example.com',planType:'pro'}}
    if(method==='model/list')return {data:[]}
    if(method==='account/rateLimits/read')return read(this.credits)
    if(method==='account/rateLimitResetCredit/consume')return this.consume(params)
    return {}
  }
  notice(method:string,params:any):void {this.emit('notification',{method,params})}
  respond():void {}
  reject():void {}
  async stop():Promise<void> {this.alive=false;this.emit('exit')}
}
const dirs:string[]=[],services:CodexAccounts[]=[]
afterEach(async()=>{for(const service of services.splice(0))await service.shutdown();for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})
async function setup() {
  const dir=mkdtempSync(join(tmpdir(),'apex-reset-credits-'));dirs.push(dir)
  const store=new Store(dir),server=new Server(),service=new CodexAccounts({store,changed:()=>{},openLogin:async()=>{},spawn:async()=>server});services.push(service)
  const account=service.create({label:'ChatGPT',letter:'C',color:'#000'})
  await service.refresh(account.id)
  return {store,server,service,account}
}

it('stores credits on refresh and keeps them when a limits notification has none',async()=>{
  const t=await setup()
  expect(t.store.account(t.account.id)?.resetCredits?.available).toBe(2)
  t.server.notice('account/rateLimits/updated',{rateLimits:{primary:{usedPercent:90,windowDurationMins:10080,resetsAt:NOW/1000+DAY}}})
  expect(t.store.account(t.account.id)?.usage?.windows?.[0].utilization).toBe(.9);expect(t.store.account(t.account.id)?.resetCredits?.available).toBe(2)
})

it('spends the credit expiring first, rereads the limits and never spends a second one when an outcome is lost',async()=>{
  const t=await setup()
  let first=true
  t.server.consume=async()=>{if(first){first=false;throw Error('Pas de réponse de Codex')}t.server.credits=[credit('late',NOW/1000+22*DAY)];return {outcome:'alreadyRedeemed'}}
  await expect(t.service.useResetCredit(t.account.id)).rejects.toThrow('Pas de réponse')
  // The lost attempt's credit is still listed: the retry is the same attempt, with the same key.
  expect(await t.service.useResetCredit(t.account.id)).toBe('alreadyRedeemed')
  const consumed=()=>t.server.calls.filter(call=>call.method==='account/rateLimitResetCredit/consume')
  expect(consumed()).toHaveLength(2);expect(consumed()[0].params).toEqual({idempotencyKey:expect.any(String),creditId:'soon'})
  expect(consumed()[1].params).toEqual(consumed()[0].params)
  expect(t.store.account(t.account.id)?.resetCredits?.available).toBe(1)
  // A settled attempt frees the key: the next reset is a new request.
  t.server.consume=async()=>({outcome:'nothingToReset'})
  expect(await t.service.useResetCredit(t.account.id)).toBe('nothingToReset')
  expect(consumed()[2].params).toEqual({idempotencyKey:expect.any(String),creditId:'late'});expect(consumed()[2].params.idempotencyKey).not.toBe(consumed()[0].params.idempotencyKey)
})

it('after a lost reply, resends that same attempt even when its credit is gone, so one click never costs two',async()=>{
  const t=await setup()
  // ChatGPT redeemed "soon", but the reply never reached Apex.
  t.server.consume=async()=>{t.server.credits=[credit('late',NOW/1000+22*DAY)];throw Error('Pas de réponse de Codex')}
  await expect(t.service.useResetCredit(t.account.id)).rejects.toThrow('Pas de réponse')
  t.server.consume=async()=>({outcome:'alreadyRedeemed'})
  expect(await t.service.useResetCredit(t.account.id)).toBe('alreadyRedeemed')
  const consumed=()=>t.server.calls.filter(call=>call.method==='account/rateLimitResetCredit/consume')
  expect(consumed()[1].params).toEqual(consumed()[0].params);expect(consumed()[1].params.creditId).toBe('soon')
  // Settled: the next click is a new attempt on the credit that is left.
  t.server.consume=async()=>({outcome:'reset'})
  expect(await t.service.useResetCredit(t.account.id)).toBe('reset')
  expect(consumed()[2].params.creditId).toBe('late');expect(consumed()[2].params.idempotencyKey).not.toBe(consumed()[0].params.idempotencyKey)
  const reads=t.server.calls.map(call=>call.method).filter(method=>method.startsWith('account/rateLimit'))
  expect(reads.slice(-3)).toEqual(['account/rateLimits/read','account/rateLimitResetCredit/consume','account/rateLimits/read'])
})

it('keeps the attempt held through an error reply too, for a day; a credit spent elsewhere is never sent',async()=>{
  const t=await setup()
  // The app-server can answer with an error after ChatGPT already redeemed the credit.
  t.server.consume=async()=>{throw new CodexRejected('upstream timeout')}
  await expect(t.service.useResetCredit(t.account.id)).rejects.toThrow('upstream timeout')
  await expect(t.service.useResetCredit(t.account.id)).rejects.toThrow('upstream timeout')
  const consumed=()=>t.server.calls.filter(call=>call.method==='account/rateLimitResetCredit/consume')
  expect(consumed()[1].params).toEqual(consumed()[0].params)
  // A day later the held attempt lapses. The ChatGPT app spent "soon" meanwhile; Apex's stored list still shows it.
  vi.useFakeTimers({now:Date.now()+86400000+1000,toFake:['Date']})
  try {
    t.server.credits=[credit('late',NOW/1000+22*DAY)];t.server.consume=async()=>({outcome:'reset'})
    expect(t.store.account(t.account.id)?.resetCredits?.credits?.map(c=>c.id)).toContain('soon')
    expect(await t.service.useResetCredit(t.account.id)).toBe('reset')
    expect(consumed()[2].params.creditId).toBe('late');expect(consumed()[2].params.idempotencyKey).not.toBe(consumed()[0].params.idempotencyKey)
  } finally {vi.useRealTimers()}
})

it('does not call ChatGPT to spend when none is left or one is still being redeemed',async()=>{
  const t=await setup()
  t.server.credits=[];expect(await t.service.useResetCredit(t.account.id)).toBe('noCredit')
  t.server.credits=[{...credit('busy',NOW/1000+DAY),status:'redeeming'},credit('late',NOW/1000+22*DAY)]
  await expect(t.service.useResetCredit(t.account.id)).rejects.toThrow('déjà en cours')
  expect(t.server.calls.some(call=>call.method==='account/rateLimitResetCredit/consume')).toBe(false)
})

it('refuses an unknown outcome instead of reporting a reset',async()=>{
  const t=await setup()
  t.server.consume=async()=>({outcome:'surprise'})
  await expect(t.service.useResetCredit(t.account.id)).rejects.toThrow('Réponse inattendue')
})
