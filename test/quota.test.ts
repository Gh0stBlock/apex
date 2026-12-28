import {describe,it,expect,vi} from 'vitest'
import {activeAccountCounts,FIVE_HOUR_RESERVE_PERCENT,FULL_QUOTA_MAX_MS,isFullQuotaActive,planSend,quotaResetPassed,OTHER_WINDOW_RESERVE_PERCENT,sanitizeFullQuotaUntil,sharedQuota,modelQuota,conversationQuota,routeProviderAccount,accountReserveState,accountUnblockAtMs,providerReserveStatus} from '../src/shared/quota'
import {codexUsage} from '../src/main/codexAccounts'
import type {Account} from '../src/shared/types'

const now=Date.now(),early=Math.ceil(now/1000)+3600,late=early+86400
const iso=(t:number)=>new Date(t*1000).toISOString()
const a:Account={id:'a',label:'Fixture',configDir:'/private/account',email:'PRIVATE',letter:'A',color:'#000',loggedIn:true,kind:'cli',
  models:[{value:'default',label:'Default',resolvedModel:'claude-fable-5-2'},{value:'fable',label:'Fable 5.2'},{value:'sonnet',label:'Sonnet'}]}
describe('shared account and model quotas',()=>{
  it('keeps Fable separate from common windows, including the default alias and latest applicable reset',()=>{
    const account={...a,usage:{status:'rejected',rateLimitType:'five_hour',resetsAt:early,updatedAt:now,
      fiveHour:{utilization:1,resetsAt:early},sevenDay:{utilization:.661234,resetsAt:late},scoped:[{label:'Fable',utilization:1,resetsAt:late,sharePercent:50}]}}
    expect(modelQuota(account,'fable',now)).toEqual({status:'blocked',blockedUntil:iso(late)})
    expect(modelQuota(account,'default',now)).toEqual(modelQuota(account,'fable',now))
    expect(modelQuota(account,'sonnet',now)).toEqual({status:'blocked',blockedUntil:iso(early)})
    expect(sharedQuota(account,now).windows[1]).toMatchObject({scope:'account',usedPercent:66.1234,remainingPercent:33.8766})
    expect(sharedQuota(account,now).windows[2]).toMatchObject({scope:'model',model:'Fable',resetsAt:iso(late),shareOfWeeklyPercent:50})
    account.usage.fiveHour.utilization=.25
    Object.assign(account.usage,{rateLimitType:'seven_day_overage_included',resetsAt:late})
    expect(modelQuota(account,'sonnet',now).status).toBe('available')
    expect(conversationQuota(account,'sonnet',{accountId:a.id,resetsAt:early},now).blockedUntil).toBe(iso(early))
    expect(conversationQuota(account,'sonnet',{accountId:a.id,resetsAt:late,model:'fable'},now).status).toBe('available')
    expect(JSON.stringify(sharedQuota(account,now))).not.toContain('PRIVATE')
  })
  it('exposes stale observations, missing dates, expired credits and API caps honestly',()=>{
    const stale={...a,usage:{status:'allowed',updatedAt:now-1e8,sevenDay:{utilization:.32,resetsAt:now/1000-1}},
      resetCredits:{available:1,updatedAt:now-1e8,credits:[{id:'SENSITIVE',grantedAt:1,expiresAt:now/1000-1}]}}
    expect(sharedQuota(stale,now)).toMatchObject({windows:[{resetPassed:true,usedPercent:32,remainingPercent:null}],resetCredits:{available:0,hasUnused:false}})
    expect(modelQuota(stale,'fable',now).status).toBe('unknown')
    expect(modelQuota(a,'sonnet',now).status).toBe('unknown')
    expect(modelQuota({...a,usage:{status:'rejected',updatedAt:now}},'sonnet',now)).toEqual({status:'blocked',blockedUntil:null})
    expect(sharedQuota({...a,provider:'experiential',apiKeyLimits:{dailyLimitUsd:5,dailyRemainingUsd:0,requestsPerMinute:20,updatedAt:now}})).toMatchObject({apiLimits:{dailyLimitUsd:5,dailyRemainingUsd:0,requestsPerMinute:20,tokensPerMinute:null},accountStatus:{status:'blocked',blockedUntil:null}})
  })
  it('keeps Codex quota pools scoped, preserves sparse updates, and requires a provider decision for reopening',()=>{
    const bucket=(usedPercent:number,resetsAt:number)=>({usedPercent,resetsAt,windowDurationMins:300})
    const read=codexUsage({ordinaryUsageAllowed:true,rateLimits:{limitId:'codex',primary:bucket(20,early)},rateLimitsByLimitId:{burst:{normalModelSlug:'gpt-normal',primary:bucket(100,late)}}})!
    const updated=codexUsage({rateLimits:{limitId:'burst',primary:bucket(100,early)}},read)!
    expect(updated.windows).toEqual(read.windows)
    expect(modelQuota({...a,provider:'codex',usage:updated},'gpt-normal',now).status).toBe('available')
    expect(modelQuota({...a,provider:'codex',usage:updated},'burst',now)).toEqual({status:'blocked',blockedUntil:iso(early)})
    const spend=codexUsage({ordinaryUsageAllowed:false,rateLimits:{primary:bucket(10,early),spendControlReached:true,individualLimit:{remainingPercent:0,resetsAt:late}}})
    expect(modelQuota({...a,provider:'codex',usage:spend},'gpt-normal',now)).toEqual({status:'blocked',blockedUntil:iso(late)})
    expect(sharedQuota({...a,provider:'codex',usage:spend},now).windows.at(-1)).toMatchObject({label:'Spend control',remainingPercent:0,resetsAt:iso(late)})
    const missing=codexUsage({rateLimits:{limitId:'codex',primary:bucket(1,early)},ordinaryUsageAllowed:null},read)
    expect(modelQuota({...a,provider:'codex',usage:missing},'gpt-normal',now).status).toBe('unknown')
    expect(modelQuota({...a,provider:'codex',usage:codexUsage({rateLimits:{primary:bucket(20,early)},ordinaryUsageAllowed:false})},'gpt-normal',now)).toMatchObject({status:'blocked',blockedUntil:null})
  })
  it('routes Claude and connected Google accounts by reserve caps (90% on 5h, 95% on other windows), soonest reset and model',()=>{
    const t0=Date.parse('2026-11-20T14:40:00.000Z')
    const sec=(isoDate:string)=>Math.round(Date.parse(isoDate)/1000)
    const mk=(id:string,usage:Account['usage'],extra:Partial<Account>={}):Account=>({
      ...a,id,label:id,models:[{value:'default',label:'Default',resolvedModel:'claude-opus-5-5'},{value:'opus',label:'Opus 5.5',resolvedModel:'claude-opus-5-5'},{value:'fable',label:'Fable 5.2'},{value:'sonnet',label:'Sonnet 5.5'}],
      usage,...extra
    })
    const blocked1=mk('cli',{status:'rejected',rateLimitType:'seven_day',resetsAt:sec('2026-11-22T23:00:00Z'),updatedAt:t0,sevenDay:{utilization:1,resetsAt:sec('2026-11-22T23:00:00Z')},scoped:[{label:'Fable',utilization:.52,resetsAt:sec('2026-11-22T23:00:00Z'),sharePercent:50}]})
    const blocked2=mk('acme',{status:'rejected',rateLimitType:'seven_day',resetsAt:sec('2026-11-21T14:00:00Z'),updatedAt:t0,sevenDay:{utilization:1,resetsAt:sec('2026-11-21T14:00:00Z')},scoped:[{label:'Fable',utilization:.51,resetsAt:sec('2026-11-21T14:00:00Z'),sharePercent:50}]})
    const reserve7d=mk('reserve',{status:'allowed',updatedAt:t0,sevenDay:{utilization:.98,resetsAt:sec('2026-11-20T23:00:00Z')},scoped:[{label:'Fable',utilization:.16,resetsAt:sec('2026-11-20T23:00:00Z'),sharePercent:50}]})
    const under7d=mk('claude1',{status:'allowed',updatedAt:t0,sevenDay:{utilization:.94,resetsAt:sec('2026-11-25T14:00:00Z')},scoped:[{label:'Fable',utilization:.66,resetsAt:sec('2026-11-25T14:00:00Z'),sharePercent:50}]})
    const under5h=mk('claude2',{status:'allowed',updatedAt:t0,fiveHour:{utilization:.82,resetsAt:sec('2026-11-20T18:20:00Z')},sevenDay:{utilization:.09,resetsAt:sec('2026-11-27T13:00:00Z')},scoped:[{label:'Fable',utilization:.07,resetsAt:sec('2026-11-27T13:00:00Z'),sharePercent:50}]})
    const pool=[blocked1,blocked2,reserve7d,under7d,under5h]
    // Under reserve: 5h resetting today 18:20Z wins over 7d resetting Nov 25, while 98% 7d stays in reserve.
    expect(routeProviderAccount(pool,'claude','claude-opus-5-5',{now:t0})?.account.id).toBe('claude2')
    expect(accountReserveState(reserve7d,'claude-opus-5-5',t0)).toMatchObject({tier:'reserve',inReserve:true})
    // Once 5h reaches 90% reserve, switch to claude1 (7d=94% < 95%).
    under5h.usage!.fiveHour!.utilization=.90
    expect(routeProviderAccount(pool,'claude','claude-opus-5-5',{now:t0})?.account.id).toBe('claude1')
    // Once claude1 hits 95% 7d reserve too, pick soonest reset among reserve accounts (claude2 18:20Z).
    under7d.usage!.sevenDay!.utilization=.95
    expect(routeProviderAccount(pool,'claude','claude-opus-5-5',{now:t0})?.account.id).toBe('claude2')
    // Model-scoped reserve: Fable at 95% puts claude2 in reserve for Fable while keeping it under reserve for Opus.
    under5h.usage!.fiveHour!.utilization=.40
    under7d.usage!.sevenDay!.utilization=.60
    under5h.usage!.scoped![0].utilization=.95
    expect(routeProviderAccount(pool,'claude','claude-opus-5-5',{now:t0})?.account.id).toBe('claude2')
    expect(routeProviderAccount(pool,'claude','fable',{now:t0})?.account.id).toBe('claude1')
    // All blocked: omitted when includeBlocked is false, soonest-to-reopen when includeBlocked is true.
    expect(routeProviderAccount([blocked1,blocked2],'claude','claude-opus-5-5',{now:t0,includeBlocked:false})).toBeUndefined()
    expect(routeProviderAccount([blocked1,blocked2],'claude','claude-opus-5-5',{now:t0,includeBlocked:true})?.account.id).toBe('acme')
    // Connected Google accounts follow the exact same reserve + earliest reset + model rules, ignoring signed-out accounts.
    const g1:Account={...a,id:'g1',provider:'antigravity',models:[{value:'gemini-4-neon',label:'Neon'}],usage:{status:'allowed',updatedAt:t0,fiveHour:{utilization:.91,resetsAt:sec('2026-11-20T16:00:00Z')},sevenDay:{utilization:.2,resetsAt:sec('2026-11-26T00:00:00Z')}}}
    const g2:Account={...a,id:'g2',provider:'antigravity',models:[{value:'gemini-4-neon',label:'Neon'}],usage:{status:'allowed',updatedAt:t0,fiveHour:{utilization:.15,resetsAt:sec('2026-11-20T18:00:00Z')},sevenDay:{utilization:.3,resetsAt:sec('2026-11-26T00:00:00Z')}}}
    const gOut:Account={...g2,id:'g3',loggedIn:false,usage:{status:'allowed',updatedAt:t0,fiveHour:{utilization:.01,resetsAt:sec('2026-11-20T15:00:00Z')}}}
    expect(routeProviderAccount([g1,g2,gOut],'antigravity','gemini-4-neon',{now:t0})?.account.id).toBe('g2')
  })
  it('enforces hard reserve ceilings with allowReserve:false and computes earliest pool unblock time accurately',()=>{
    const t0=Date.parse('2026-11-20T15:00:00.000Z')
    const sec=(isoDate:string)=>Math.round(Date.parse(isoDate)/1000)
    const mk=(id:string,usage:Account['usage']):Account=>({
      ...a,id,label:id,models:[{value:'claude-opus-5-5',label:'Opus 5.5'},{value:'fable',label:'Fable 5.2'}],usage
    })
    // Account A has BOTH 5h at 94% (resets 17:00Z) AND 7d at 97% (resets Nov 23): cannot unblock until Nov 23!
    const bothConstrained=mk('a',{status:'allowed',updatedAt:t0,fiveHour:{utilization:.94,resetsAt:sec('2026-11-20T17:00:00Z')},sevenDay:{utilization:.97,resetsAt:sec('2026-11-23T00:00:00Z')}})
    // Account B only has 5h at 91% (resets 18:30Z), 7d is 40%: unblocks at 18:30Z!
    const onlyFiveHour=mk('b',{status:'allowed',updatedAt:t0,fiveHour:{utilization:.91,resetsAt:sec('2026-11-20T18:30:00Z')},sevenDay:{utilization:.40,resetsAt:sec('2026-11-26T00:00:00Z')}})
    // Account C is blocked on 7d (100%, resets Nov 21 14:00Z)
    const hardBlocked=mk('c',{status:'rejected',rateLimitType:'seven_day',resetsAt:sec('2026-11-21T14:00:00Z'),updatedAt:t0,sevenDay:{utilization:1,resetsAt:sec('2026-11-21T14:00:00Z')}})
    expect(accountUnblockAtMs(bothConstrained,'claude-opus-5-5',t0)).toBe(Date.parse('2026-11-23T00:00:00Z'))
    expect(accountUnblockAtMs(onlyFiveHour,'claude-opus-5-5',t0)).toBe(Date.parse('2026-11-20T18:30:00Z'))
    expect(accountUnblockAtMs(hardBlocked,'claude-opus-5-5',t0)).toBe(Date.parse('2026-11-21T14:00:00Z'))
    // Strict allowReserve:false returns undefined when every account is in reserve/blocked.
    expect(routeProviderAccount([bothConstrained,onlyFiveHour,hardBlocked],'claude','claude-opus-5-5',{now:t0,allowReserve:false})).toBeUndefined()
    // Pool unblock takes the earliest account unblock across the pool: B at 18:30Z (NOT A's 5h at 17:00Z!).
    const status=providerReserveStatus([bothConstrained,onlyFiveHour,hardBlocked],'claude','claude-opus-5-5',{now:t0,preferredId:'a'})
    expect(status.available).toBeUndefined()
    expect(status.allConstrained).toBe(true)
    expect(status.nextResetAtMs).toBe(Date.parse('2026-11-20T18:30:00Z'))
    expect(status.refreshAccountIds).toEqual(['b','c','a'])
    expect(status.reserveWindow?.label).toBe('5h')
    // Soft reserve pauses never make conversationQuota claim a hard provider block.
    expect(conversationQuota(onlyFiveHour,'claude-opus-5-5',{accountId:'b',resetsAt:sec('2026-11-20T18:30:00Z'),reserve:true},t0).status).toBe('available')
  })
  it('orders under_reserve and reserve accounts by headroom per day and active load when active is provided, while keeping legacy order without it',()=>{
    const t0=Date.parse('2026-12-24T04:00:00.000Z')
    const atDays=(d:number)=>Math.round((t0+d*86_400_000)/1000)
    const mk=(id:string,usage:Account['usage']):Account=>({
      ...a,id,label:id,models:[{value:'opus',label:'Opus',resolvedModel:'claude-opus-5-6'}],usage
    })
    // A resets sooner (1d) with only 5% left before 95% cap -> score 5/1 = 5.
    // B resets later (2d) with 40% left before 95% cap -> score 40/2 = 20.
    const lowSoon=mk('a',{status:'allowed',updatedAt:t0,sevenDay:{utilization:.90,resetsAt:atDays(1)}})
    const roomyLater=mk('b',{status:'allowed',updatedAt:t0,sevenDay:{utilization:.55,resetsAt:atDays(2)}})
    const unobserved=mk('cold',undefined)
    const stale=mk('stale',{status:'allowed',updatedAt:t0-1e8,sevenDay:{utilization:.10,resetsAt:atDays(-1)}})

    // Without active: legacy order picks soonest reset (a), unchanged.
    expect(routeProviderAccount([lowSoon,roomyLater,unobserved,stale],'claude','opus',{now:t0})?.account.id).toBe('a')

    // With active: roomyLater (20) beats lowSoon (5), and cold/stale stay in tier 'unknown' (never treated as empty).
    const empty=new Map<string,number>()
    const picked=routeProviderAccount([lowSoon,roomyLater,unobserved,stale],'claude','opus',{now:t0,active:empty})
    expect(picked?.account.id).toBe('b')
    expect(picked?.candidates.map(c=>[c.account.id,c.tier])).toEqual([['b','under_reserve'],['a','under_reserve'],['stale','unknown'],['cold','unknown']])

    // Active conversations divide score by (1 + active): b with 4 active (20/5=4) loses to a with 0 active (5/1=5).
    expect(routeProviderAccount([lowSoon,roomyLater],'claude','opus',{now:t0,active:new Map([['b',4]])})?.account.id).toBe('a')

    // Bottleneck window ("window that leaves the least"): c has huge 7d headroom (40/2=20) but 5h at 88% -> (90-88)/0.5 = 4 < 5.
    const tight5h=mk('c',{status:'allowed',updatedAt:t0,fiveHour:{utilization:.88,resetsAt:atDays(0.1)},sevenDay:{utilization:.55,resetsAt:atDays(2)}})
    expect(routeProviderAccount([lowSoon,tight5h],'claude','opus',{now:t0,active:empty})?.account.id).toBe('a')

    // Equality falls back to current order (soonest reset wins): both have score 10 (10/1 vs 20/2).
    const tieSoon=mk('t1',{status:'allowed',updatedAt:t0,sevenDay:{utilization:.85,resetsAt:atDays(1)}})
    const tieLater=mk('t2',{status:'allowed',updatedAt:t0,sevenDay:{utilization:.75,resetsAt:atDays(2)}})
    expect(routeProviderAccount([tieLater,tieSoon],'claude','opus',{now:t0,active:empty})?.account.id).toBe('t1')

    // preferredId wins when within 20% of best (>= 0.8 * best, exact boundary inclusive), loses below 80%.
    const best10=mk('best',{status:'allowed',updatedAt:t0,sevenDay:{utilization:.85,resetsAt:atDays(1)}}) // score 10
    const pref8=mk('pref8',{status:'allowed',updatedAt:t0,sevenDay:{utilization:.87,resetsAt:atDays(1)}}) // score 8 = 0.8 * 10
    const pref79=mk('pref79',{status:'allowed',updatedAt:t0,sevenDay:{utilization:.871,resetsAt:atDays(1)}}) // score 7.9 < 8
    expect(routeProviderAccount([best10,pref8],'claude','opus',{now:t0,preferredId:'pref8',active:empty})?.account.id).toBe('pref8')
    expect(routeProviderAccount([best10,pref79],'claude','opus',{now:t0,preferredId:'pref79',active:empty})?.account.id).toBe('best')
    // preferredId never beats a higher tier.
    const inReserve=mk('res',{status:'allowed',updatedAt:t0,sevenDay:{utilization:.96,resetsAt:atDays(1)}})
    expect(routeProviderAccount([best10,inReserve],'claude','opus',{now:t0,preferredId:'res',active:empty})?.account.id).toBe('best')

    // Inside reserve tier: uses remaining headroom to 100% so less-used / quieter accounts still score higher (never inverted).
    const resRoomy=mk('r1',{status:'allowed',updatedAt:t0,sevenDay:{utilization:.96,resetsAt:atDays(1)}}) // (100-96)/1 = 4
    const resTight=mk('r2',{status:'allowed',updatedAt:t0,sevenDay:{utilization:.99,resetsAt:atDays(2)}}) // (100-99)/2 = 0.5
    expect(routeProviderAccount([resTight,resRoomy],'claude','opus',{now:t0,active:empty})?.account.id).toBe('r1')
    expect(routeProviderAccount([resTight,resRoomy],'claude','opus',{now:t0,active:new Map([['r1',9]])})?.account.id).toBe('r2')

    // providerReserveStatus forwards active.
    expect(providerReserveStatus([lowSoon,roomyLater],'claude','opus',{now:t0,active:empty}).available?.account.id).toBe('b')
  })
  it('keeps an open conversation on its under_reserve account across shifting neighbour loads, switching once it reaches reserve or loses model support',()=>{
    const t0=Date.parse('2026-12-24T04:20:00.000Z')
    const atDays=(d:number)=>Math.round((t0+d*86_400_000)/1000)
    const mk=(id:string,usage:Account['usage'],models=a.models):Account=>({...a,id,label:id,models,usage})
    const current=mk('cur',{status:'allowed',updatedAt:t0,sevenDay:{utilization:.88,resetsAt:atDays(3)}}) // score ~2.33
    const roomy=mk('roomy',{status:'allowed',updatedAt:t0,sevenDay:{utilization:.20,resetsAt:atDays(1)}}) // score 75
    const mid=mk('mid',{status:'allowed',updatedAt:t0,sevenDay:{utilization:.55,resetsAt:atDays(2)}}) // score 20

    // Ten messages while neighbours start and finish: open conversation stays on cur with zero hops.
    const neighbourLoads=[0,1,4,2,8,0,3,10,5,1]
    for(const load of neighbourLoads){
      const active=new Map([['cur',load],['roomy',load%2],['mid',0]])
      const routed=routeProviderAccount([current,roomy,mid],'claude','sonnet',{now:t0,preferredId:'cur',active,stayOnPreferred:true})
      expect(routed?.account.id).toBe('cur')
    }

    // A new conversation (without stayOnPreferred) still follows the highest score.
    expect(routeProviderAccount([current,roomy,mid],'claude','sonnet',{now:t0,preferredId:'cur',active:new Map([['cur',2]]),stayOnPreferred:false})?.account.id).toBe('roomy')

    // Once current reaches reserve (95% on 7d), one switch occurs to the highest-scoring available account (mid beats roomy when roomy has 4 active: 20/1 > 75/5).
    current.usage!.sevenDay!.utilization=.95
    const afterReserve=providerReserveStatus([current,roomy,mid],'claude','sonnet',{now:t0,preferredId:'cur',active:new Map([['roomy',4]]),stayOnPreferred:true})
    expect(afterReserve.available?.account.id).toBe('mid')

    // If current stays under reserve for Sonnet but does not support the requested model, it switches to a compatible account.
    current.usage!.sevenDay!.utilization=.50
    const sonnetOnly=mk('cur',{status:'allowed',updatedAt:t0,sevenDay:{utilization:.50,resetsAt:atDays(3)}},[{value:'sonnet',label:'Sonnet'}])
    expect(routeProviderAccount([sonnetOnly,roomy],'claude','fable',{now:t0,preferredId:'cur',active:new Map(),stayOnPreferred:true})?.account.id).toBe('roomy')

    // activeAccountCounts mirrors live answering counts (starting/running only, respects statuses override and excludeId).
    const counts=activeAccountCounts(
      [
        {id:'s1',accountId:'cur',status:'running'},
        {id:'s2',accountId:'cur',status:'idle'},
        {id:'s3',accountId:'roomy',status:'starting'},
        {id:'s4',accountId:'roomy',status:'waiting'}
      ],
      {s2:'running',s3:'idle'},
      's1'
    )
    expect([...counts.entries()]).toEqual([['cur',1]])
  })
  it('validates fullQuotaUntil (<= 24 h, missing/damaged/past = off), keeps 90/95 margins, prefers under-margin then in-margin up to 100%, and excludes paid overage',()=>{
    const t0=Date.parse('2026-12-24T12:00:00.000Z')
    const sec=(ms:number)=>Math.round(ms/1000)
    expect([FIVE_HOUR_RESERVE_PERCENT,OTHER_WINDOW_RESERVE_PERCENT]).toEqual([90,95])
    for(const off of [undefined,null,0,-1,Number.NaN,Number.POSITIVE_INFINITY,'tomorrow',{},t0-1,t0]){
      expect(sanitizeFullQuotaUntil(off,t0)).toBeUndefined()
      expect(isFullQuotaActive({fullQuotaUntil:off},t0)).toBe(false)
    }
    expect(sanitizeFullQuotaUntil(t0+3_600_000,t0)).toBe(t0+3_600_000)
    expect(sanitizeFullQuotaUntil(t0+99*3_600_000,t0)).toBe(t0+FULL_QUOTA_MAX_MS)
    expect(isFullQuotaActive({fullQuotaUntil:t0+1},t0)).toBe(true)

    const mk=(id:string,usage:Account['usage'],provider:'claude'|'antigravity'='claude'):Account=>({
      ...a,id,label:id,provider,models:[{value:'opus',label:'Opus',resolvedModel:'claude-opus-5-6'},{value:'gemini-pro',label:'Gemini'}],usage
    })
    const underMargin=mk('under',{status:'allowed',updatedAt:t0,fiveHour:{utilization:.80,resetsAt:sec(t0+7_200_000)}})
    const inMargin=mk('margin',{status:'allowed',updatedAt:t0,fiveHour:{utilization:.94,resetsAt:sec(t0+3_600_000)},sevenDay:{utilization:.98,resetsAt:sec(t0+86_400_000)}})
    const unknown=mk('cold',undefined)
    const paidOverage=mk('paid',{status:'rejected',isUsingOverage:true,resetsAt:sec(t0+5_400_000),updatedAt:t0,fiveHour:{utilization:1,resetsAt:sec(t0+5_400_000)}})
    const hardFull=mk('full',{status:'rejected',resetsAt:sec(t0+9_000_000),updatedAt:t0,fiveHour:{utilization:1,resetsAt:sec(t0+9_000_000)}})

    // Full quota on: prefers under_reserve first, then unknown, then reserve up to 100%, and never paid overage or blocked.
    expect(providerReserveStatus([inMargin,underMargin,paidOverage],'claude','opus',{now:t0,fullQuota:true}).available?.account.id).toBe('under')
    expect(providerReserveStatus([inMargin,paidOverage,hardFull],'claude','opus',{now:t0,fullQuota:false}).allConstrained).toBe(true)
    expect(providerReserveStatus([inMargin,paidOverage,hardFull],'claude','opus',{now:t0,fullQuota:true}).available?.account.id).toBe('margin')
    expect(providerReserveStatus([unknown],'claude','opus',{now:t0,fullQuota:true}).available?.tier).toBe('unknown')
    const exhaustedStatus=providerReserveStatus([paidOverage,hardFull],'claude','opus',{now:t0,fullQuota:true})
    expect(exhaustedStatus.available).toBeUndefined()
    expect(exhaustedStatus.allConstrained).toBe(true)
    expect(exhaustedStatus.nextResetAtMs).toBe(sec(t0+5_400_000)*1000)

    // Google follows the same full-quota routing and 100% unblock calculation.
    const gMargin=mk('g-margin',{status:'observed',updatedAt:t0,fiveHour:{utilization:.96,resetsAt:sec(t0+3_600_000)},sevenDay:{utilization:.97,resetsAt:sec(t0+300_000_000)}},'antigravity')
    const gFull5h=mk('g-full',{status:'rejected',resetsAt:sec(t0+3_600_000),updatedAt:t0,fiveHour:{utilization:1,resetsAt:sec(t0+3_600_000)},sevenDay:{utilization:.97,resetsAt:sec(t0+300_000_000)}},'antigravity')
    expect(providerReserveStatus([gMargin],'antigravity','gemini-pro',{now:t0,fullQuota:false}).allConstrained).toBe(true)
    expect(providerReserveStatus([gMargin],'antigravity','gemini-pro',{now:t0,fullQuota:true}).available?.account.id).toBe('g-margin')
    expect(accountUnblockAtMs(gFull5h,'gemini-pro',t0,true)).toBe(sec(t0+3_600_000)*1000)
  })
  it('decides alike for every engine whether a prompt leaves here, from another account, or waits',()=>{
    const at=1_800_000_000_000,reset=at/1000+3600,auto={autoSwitch:true},full={autoSwitch:true,fullQuotaUntil:at+3_600_000}
    const mk=(id:string,usage?:Account['usage'],provider?:Account['provider']):Account=>({...a,id,provider,...(provider?{models:[{value:'sonnet',label:'Sonnet'}]}:{}),usage})
    const used=(utilization:number,more={}):Account['usage']=>({status:'allowed',updatedAt:at,fiveHour:{utilization,resetsAt:reset},...more})
    for(const provider of ['claude','antigravity'] as const) {
      const never=mk('never',undefined,provider),free=mk('free',used(.2),provider),tight=mk('tight',used(.93),provider),other=mk('other',used(.95),provider),paid=mk('paid',used(1,{isUsingOverage:true}),provider)
      const plan=(accounts:Account[],routing?:'auto'|'manual',prefs:Parameters<typeof planSend>[4]=auto)=>planSend(()=>accounts,accounts[0],'sonnet',routing,prefs,{now:at,stayOnPreferred:true})
      // Nothing ever read, or room left: it leaves from where it is.
      for(const accounts of [[never],[never,free],[free,tight]])expect(plan(accounts)).toEqual({action:'send'})
      expect(plan([tight,free])).toEqual({action:'switch',account:free})
      expect(plan([tight,never])).toEqual({action:'switch',account:never})
      expect(plan([tight,other])).toMatchObject({action:'wait',reason:'reserve',window:{usedPercent:93},dueAt:reset*1000})
      // An account chosen by hand, or automatic switching off: never moved nor held back.
      expect(plan([tight,free],'manual')).toEqual({action:'send'})
      expect(plan([tight,other],undefined,{autoSwitch:false})).toEqual({action:'send'})
      expect(plan([tight,other],'auto',{autoSwitch:false})).toMatchObject({action:'wait'})
      // Use full quota spends the reserve, and holds back only what would be paid.
      expect(plan([tight,other],undefined,full)).toEqual({action:'send'})
      expect(plan([paid,mk('empty',used(1,{status:'rejected',resetsAt:reset}),provider)],undefined,full)).toMatchObject({action:'wait',reason:'limit'})
      expect(plan([paid,tight])).toEqual({action:'send'})
    }
    expect(planSend(()=>[mk('gpt',used(.99),'codex')],mk('gpt',used(.99),'codex'),'sonnet','auto',auto,{now:at})).toEqual({action:'send'})
    // Counting active conversations reads them all: not done for an answer that does not need it.
    const active=vi.fn(()=>new Map<string,number>());planSend(()=>[mk('free',used(.2))],mk('free',used(.2)),'sonnet',undefined,auto,{now:at,active});expect(active).not.toHaveBeenCalled()
  })
  it('sees the same reset for every window, once and only for a reading taken before it',()=>{
    const at=1_800_000_000_000,past=at/1000-60,later=at/1000+60,read=(updatedAt:number,more={})=>({status:'allowed' as const,updatedAt,...more})
    expect(quotaResetPassed(undefined,at)).toBe(false);expect(quotaResetPassed(read(at-3_600_000),at)).toBe(false)
    for(const more of [{fiveHour:{utilization:.9,resetsAt:past}},{sevenDay:{utilization:.9,resetsAt:past}},{scoped:[{label:'Fable',utilization:.9,resetsAt:past}]},{resetsAt:past}]) {
      expect(quotaResetPassed(read(at-3_600_000,more),at)).toBe(true);expect(quotaResetPassed(read(at-1000,more),at)).toBe(false)
    }
    expect(quotaResetPassed(read(at-3_600_000,{fiveHour:{utilization:.9,resetsAt:later},sevenDay:{utilization:.9,resetsAt:0}}),at)).toBe(false)
  })
})
