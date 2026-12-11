import {expect,it} from 'vitest'
import {claudeResetCredits} from '../src/main/claudeResets'
import {usableResetCredits} from '../src/shared/resetCredits'
import {scopedWindows,usageFromProbe} from '../src/main/accounts'

const NOW=Date.parse('2026-11-10T02:00:00Z'),DAY=86400000,ACCOUNT='acct-fixture'
const config=(cache:Record<string,unknown>|undefined,extra:Record<string,unknown>={})=>({oauthAccount:{accountUuid:ACCOUNT,emailAddress:'alex@example.com'},...(cache?{unusedLimitResetStatusCache:{accountUuid:ACCOUNT,...cache}}:{}),...extra})

it('reads what the official terminal saved: available, none, unknown, another account or lapsed',()=>{
  // Shape written by Claude Code 2.1.321 on 2026-11-10 for all three accounts.
  const saved=claudeResetCredits(config({holdsUnusedReset:true,checkedAt:NOW-3600000,validUntil:NOW-3600000+3*DAY}),NOW,'Alex@Example.com')
  expect(saved).toEqual({available:1,countUnknown:true,updatedAt:NOW-3600000,validUntil:NOW-3600000+3*DAY,credits:[{id:'claude-limit-reset',grantedAt:(NOW-3600000)/1000}]})
  // Shown until the answer lapses, even if no later probe rereads it.
  expect(usableResetCredits({loggedIn:true,resetCredits:saved!},NOW).count).toBe(1)
  expect(usableResetCredits({loggedIn:true,resetCredits:saved!},NOW+3*DAY).count).toBe(0)
  // Another account signed in to this config since the answer was saved.
  expect(claudeResetCredits(config({holdsUnusedReset:true,checkedAt:NOW-3600000,validUntil:NOW+DAY}),NOW,'other@example.com')).toBeUndefined()
  // An answer shorter than three days ends with the last reset's expiry.
  expect(claudeResetCredits(config({holdsUnusedReset:true,checkedAt:NOW-3600000,validUntil:NOW+DAY}),NOW)?.credits?.[0].expiresAt).toBe((NOW+DAY)/1000)
  expect(claudeResetCredits(config({holdsUnusedReset:false,checkedAt:NOW-3600000,validUntil:NOW+DAY}),NOW)).toBeNull()
  for(const unknown of [config(undefined),config({holdsUnusedReset:true,checkedAt:NOW-4*DAY,validUntil:NOW-DAY}),{...config({holdsUnusedReset:true,checkedAt:NOW-1000,validUntil:NOW+DAY}),oauthAccount:{accountUuid:'someone-else'}},config({holdsUnusedReset:true,checkedAt:NOW+60000,validUntil:NOW+DAY}),undefined])
    expect(claudeResetCredits(unknown,NOW)).toBeUndefined()
})

it('reads the per-model weekly limit (Fable, up to 50% of the weekly limit) from the official usage answer',()=>{
  // `rate_limits` as returned by Claude Code 2.1.321 get_usage on 2026-11-10.
  const rl={five_hour:{utilization:7,resets_at:'2026-11-10T06:20:00.431666+00:00'},seven_day:{utilization:3,resets_at:'2026-11-13T23:00:00.431689+00:00'},
    limits:[{kind:'session',percent:7,resets_at:'2026-11-10T06:20:00.431666+00:00',scope:null},{kind:'weekly_all',percent:3,resets_at:'2026-11-13T23:00:00.431689+00:00',scope:null},{kind:'weekly_scoped',group:'weekly',percent:12,resets_at:'2026-11-13T23:00:00.431833+00:00',scope:{model:{display_name:'Fable',id:null},surface:null}}],
    weekly_scoped_shares:[{limit_index:2,used_percent_of_weekly:0,allowance_percent_of_weekly:50}],model_scoped:[{display_name:'Fable',utilization:12,resets_at:'2026-11-13T23:00:00.431833+00:00'}]}
  expect(scopedWindows(rl)).toEqual([{label:'Fable',utilization:.12,resetsAt:Math.round(Date.parse('2026-11-13T23:00:00.431833Z')/1000),sharePercent:50}])
  expect(usageFromProbe({rate_limits:rl})?.scoped?.[0].label).toBe('Fable')
  expect(scopedWindows({limits:[{kind:'weekly_scoped',percent:'x',scope:{model:{display_name:'Fable'}}},{kind:'weekly_scoped',percent:5,resets_at:null,scope:{model:{display_name:'Fable'}}}]})).toEqual([])
  expect(usageFromProbe({rate_limits:{seven_day:{utilization:3,resets_at:'2026-11-13T23:00:00Z'}}})?.scoped).toBeUndefined()
})

it('does not mark the whole account limited when only Fable’s (or another model’s) weekly limit is reached',async()=>{
  const {usageLimited}=await import('../src/shared/types')
  const later=Math.round(NOW/1000)+DAY/1000
  for(const rateLimitType of ['seven_day_overage_included','seven_day_opus','seven_day_sonnet'])
    expect(usageLimited({status:'rejected',rateLimitType,resetsAt:later,updatedAt:NOW},NOW)).toBe(false)
  for(const rateLimitType of ['five_hour','seven_day',undefined])
    expect(usageLimited({status:'rejected',rateLimitType,resetsAt:later,updatedAt:NOW},NOW)).toBe(true)
})
