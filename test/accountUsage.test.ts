import {expect,it,vi} from 'vitest'
import {usageFromProbe,Accounts} from '../src/main/accounts'
import {accountUsageWindows,accountUsagePressure,primaryAccountUsage} from '../src/shared/accountUsage'
import {modelQuota} from '../src/shared/quota'
import {usageLimited,type Account} from '../src/shared/types'

const now=Date.now(),sessionReset=new Date(now+3600000).toISOString(),weekReset=new Date(now+86400000).toISOString()
const account=(usage:Account['usage']):Account=>({id:'fixture',kind:'cli',configDir:null,label:'Fixture',letter:'F',color:'#000',loggedIn:true,usage})

it('uses the weekly window for the observed empty five-hour object, without inventing a plan or unlimited allowance',()=>{
  const usage=usageFromProbe({rate_limits:{five_hour:{utilization:0,resets_at:null},seven_day:{utilization:49,resets_at:weekReset}}})!
  expect(usage.fiveHour).toBeUndefined()
  expect(accountUsageWindows(account(usage),now).map(window=>window.label)).toEqual(['7 jours'])
  expect(primaryAccountUsage(account(usage),now)?.utilization).toBe(.49)
  expect(usageLimited(usage,now)).toBe(false)
  expect(accountUsageWindows(account(undefined),now)).toEqual([])
})
it('retains actual five-hour windows for Max and temporarily limited Ultra accounts, and still enforces weekly limits',()=>{
  const usage=usageFromProbe({rate_limits:{five_hour:{utilization:65,resets_at:sessionReset},seven_day:{utilization:73,resets_at:weekReset}}})!
  expect(accountUsageWindows(account(usage),now).map(window=>window.label)).toEqual(['5 heures','7 jours'])
  expect(primaryAccountUsage(account(usage),now)?.utilization).toBe(.65)
  expect(accountUsagePressure(account(usage),now)).toBe(.73)
  const weeklyFull=usageFromProbe({rate_limits:{five_hour:null,seven_day:{utilization:100,resets_at:weekReset}}})!
  expect(usageLimited(weeklyFull,now)).toBe(true)
  expect(usageLimited({...usage,fiveHour:{utilization:1,resetsAt:Math.round(now/1000)+3600}},now)).toBe(true)
})
it('does not display a stale expired five-hour counter or fabricate zero windows from malformed data',()=>{
  const usage=usageFromProbe({rate_limits:{five_hour:{utilization:11,resets_at:new Date(now-1000).toISOString()},seven_day:{utilization:6,resets_at:weekReset}}})!
  expect(accountUsageWindows(account(usage),now).map(window=>window.label)).toEqual(['7 jours'])
  const malformed=usageFromProbe({rate_limits:{five_hour:{utilization:NaN},seven_day:{utilization:-1}}})!
  expect(accountUsageWindows(account(malformed),now)).toEqual([])
})
it('preserves omitted windows in sparse live events, clears an explicit empty session and accepts its reappearance',()=>{
  let value=account(usageFromProbe({rate_limits:{five_hour:{utilization:11,resets_at:sessionReset},seven_day:{utilization:49,resets_at:weekReset}}})!)
  value.usage!.updatedAt=now-120000
  value.usage!.isUsingOverage=true
  const service=new Accounts({state:{accounts:[value]},account:()=>value,patchAccount:vi.fn((_id,patch)=>{value={...value,...patch};return value})} as any,()=>{})
  service.updateUsage(value.id,{status:'allowed'})
  expect(value.usage?.fiveHour?.utilization).toBe(.11);expect(value.usage?.sevenDay?.utilization).toBe(.49)
  expect(value.usage?.updatedAt).toBe(now-120000)
  expect(value.usage?.isUsingOverage).toBe(true)
  service.updateUsage(value.id,{status:'allowed',unifiedWindows:{five_hour:{utilization:0,resetsAt:0}}})
  expect(value.usage?.fiveHour).toBeUndefined();expect(value.usage?.sevenDay?.utilization).toBe(.49)
  service.updateUsage(value.id,{status:'allowed',isUsingOverage:false,unifiedWindows:{five_hour:{utilization:.2,resetsAt:Math.round(now/1000)+3600}}})
  expect(primaryAccountUsage(value,now)?.label).toBe('5 heures')
  expect(value.usage?.isUsingOverage).toBe(false)
  service.dispose()
})
it('does not treat an Ultra account near its weekly cap as unused when choosing a native alternative',()=>{
  const busy=account(usageFromProbe({rate_limits:{five_hour:null,seven_day:{utilization:90,resets_at:weekReset}}})!),available={...account(usageFromProbe({rate_limits:{five_hour:{utilization:10,resets_at:sessionReset},seven_day:{utilization:20,resets_at:weekReset}}})!),id:'available'}
  const service=new Accounts({state:{accounts:[{...busy,id:'source'},busy,available]},account:(id:string)=>id==='source'?{...busy,id}:undefined} as any,()=>{})
  expect(service.alternative('source')?.id).toBe('available');service.dispose()
})
it('keeps an account-wide rejection that has not reset when a later event rejects only Fable, and keeps Fable’s row',()=>{
  const later=Math.round(now/1000)+3600
  let value=account({status:'allowed',updatedAt:now,scoped:[{label:'Fable',utilization:.4,resetsAt:later+86400,sharePercent:50}]})
  const service=new Accounts({state:{accounts:[value]},account:()=>value,patchAccount:vi.fn((_id,patch)=>{value={...value,...patch};return value})} as any,()=>{})
  service.updateUsage('fixture',{status:'rejected',rateLimitType:'five_hour',resetsAt:later})
  service.updateUsage('fixture',{status:'rejected',rateLimitType:'seven_day_overage_included',resetsAt:later+86400})
  expect(value.usage).toMatchObject({status:'rejected',rateLimitType:'five_hour',resetsAt:later});expect(usageLimited(value.usage)).toBe(true)
  expect(value.usage?.scoped?.[0].label).toBe('Fable')
  expect(modelQuota(value,'fable',now).blockedUntil).toBe(new Date((later+86400)*1000).toISOString())
  expect(modelQuota(value,'sonnet',now).blockedUntil).toBe(new Date(later*1000).toISOString())
  // On its own, a Fable rejection leaves the account usable.
  value=account({status:'allowed',updatedAt:now})
  service.updateUsage('fixture',{status:'rejected',rateLimitType:'seven_day_overage_included',resetsAt:later})
  expect(value.usage?.rateLimitType).toBe('seven_day_overage_included');expect(usageLimited(value.usage)).toBe(false)
})
