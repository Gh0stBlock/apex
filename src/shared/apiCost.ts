import type {TokenCounts,TokenUsage} from './tokenUsage'

export const API_PRICING_DATE='2027-01-02'
export const API_PRICING_SOURCES={
  claude:'https://platform.claude.com/docs/en/about-claude/pricing',
  openai:'https://developers.openai.com/api/docs/pricing',
  google:'https://aistudio.google.com/docs/pricing',
  abliteration:'https://docs.abliteration.ai/pricing',
  xai:'https://docs.x.ai/docs/models'
} as const
export type PricingProvider=keyof typeof API_PRICING_SOURCES
interface Rates {input:number;output:number;cacheRead?:number;cacheWrite?:number;cacheWriteLong?:number}
interface Price {rates:Rates;threshold?:number;long?:Rates;provider:PricingProvider}
export interface CostRange {min:number;max:number}
type CostParts=Record<'input'|'output'|'cacheRead'|'cacheWrite',CostRange>
export interface ModelCost {model:string;tokens:TokenCounts;parts:CostParts;price:Price;longContextUnknown:boolean;cacheDurationUnknown:boolean}
export interface ApiCostEstimate {models:ModelCost[];parts:CostParts;total:CostRange;unpricedTokens:number;simulation:boolean;partial:boolean;invalid?:boolean}

const claude=(input:number,output:number,cacheRead:number,threshold?:number,long?:Rates):Price=>({provider:'claude',rates:{input,output,cacheRead,cacheWrite:input*1.25,cacheWriteLong:input*2},threshold,long})
const openai=(input:number,output:number,cacheRead?:number,cacheWrite?:number,long?:Rates):Price=>({
  provider:'openai',
  rates:{input,output,cacheRead,cacheWrite,...(cacheWrite!==undefined?{cacheWriteLong:input*2.5}:{})},
  ...(long?{threshold:272000,long:{...long,...(long.cacheWrite!==undefined?{cacheWriteLong:long.input*2.5}:{})}}:{})
})
const google=(input:number,output:number,cacheRead?:number,cacheWrite?:number,threshold?:number,long?:Rates):Price=>({
  provider:'google',
  rates:{input,output,cacheRead,cacheWrite},
  ...(threshold?{threshold,long}:{})
})
const xai=(input:number,output:number,cacheRead?:number,threshold?:number,long?:Rates):Price=>({
  provider:'xai',
  rates:{input,output,cacheRead},
  ...(threshold?{threshold,long}:{})
})
/** Official first-party Standard token prices, USD / million. No alias/future-model price guessing. */
const PRICES:Record<string,Price>={
  'abliterated-model':{provider:'abliteration',rates:{input:1,output:3,cacheRead:.1,cacheWrite:1}},
  'abliterated-model-large-flash-v2':{provider:'abliteration',rates:{input:1,output:2,cacheRead:.1,cacheWrite:1}},
  'abliterated-model-large-flash':{provider:'abliteration',rates:{input:1,output:2,cacheRead:.1,cacheWrite:1}},
  'abliterated-model-large-v2':{provider:'abliteration',rates:{input:3,output:5,cacheRead:.3,cacheWrite:3}},
  'abliterated-model-large':{provider:'abliteration',rates:{input:3,output:5,cacheRead:.3,cacheWrite:3}},
  'claude-opus-5-6':claude(4,20,.2),
  'claude-opus-5-5':claude(4,20,.2),
  'claude-opus-5':claude(5,25,.5),
  'claude-opus-4-8':claude(5,25,.5),
  'claude-opus-4-7':claude(5,25,.5),
  'claude-opus-4-6':claude(5,25,.5),
  'claude-opus-4-5':claude(5,25,.5),
  'claude-opus-4-1':claude(15,75,1.5),
  'claude-opus-4':claude(15,75,1.5),
  'claude-sonnet-5-6':claude(2,10,.1),
  'claude-sonnet-5-5':claude(2,10,.1),
  'claude-sonnet-5':claude(2,10,.2),
  'claude-sonnet-4-6':claude(3,15,.3),
  'claude-sonnet-4-5':claude(3,15,.3,200000),
  'claude-sonnet-4':claude(3,15,.3,200000),
  'claude-haiku-5-5':claude(.1,.5,.01,100000,{input:.5,output:2.5,cacheRead:.05,cacheWrite:.625,cacheWriteLong:1}),
  'claude-haiku-4-5':claude(1,5,.1),
  'claude-3-5-haiku':claude(.8,4,.08),
  'claude-fable-5-2':claude(8,40,.2),
  'claude-mythos-5-2':claude(8,40,.2),
  'claude-fable-5-1':claude(10,50,.25),
  'claude-mythos-5-1':claude(10,50,.25),
  'claude-fable-5':claude(10,50,1),
  'claude-mythos-5':claude(10,50,1),
  'gemini-4-carbon':google(4,20,.2,4),
  'gemini-4-neon':google(3,15,.15,3),
  'gemini-helium':google(1.5,7.5,.075,1.5),
  'gemini-4-hydrogen':google(1.5,7.5,.075,1.5),
  'gemini-4-argon':google(4,20,.2,4),
  'gemini-3.8-flash':google(.75,3.75,.075),
  'gemini-3.6-flash':google(.75,3.75,.075),
  'gemini-3.5-flash-lite':google(.3,2.5,.03),
  'gemini-3.1-pro-preview':google(2,12,.2,undefined,200000,{input:4,output:18,cacheRead:.4}),
  'gemini-3.1-pro-preview-customtools':google(2,12,.2,undefined,200000,{input:4,output:18,cacheRead:.4}),
  'gemini-3.1-flash-lite':google(.25,1.5,.025),
  'gemini-3-flash-preview':google(.5,3,.05),
  'gemini-2.5-flash-lite':google(.1,.4,.01),
  'gpt-6.3-astra':openai(8,40,.4,10,{input:16,output:60,cacheRead:.8,cacheWrite:20}),
  'gpt-6.2-astra':openai(8,40,.4,10,{input:16,output:60,cacheRead:.8,cacheWrite:20}),
  'gpt-6.2-sol':openai(2,10,.1,2.5,{input:4,output:15,cacheRead:.2,cacheWrite:5}),
  'gpt-6.1-terra':openai(1,5,.05,1.25,{input:2,output:7.5,cacheRead:.1,cacheWrite:2.5}),
  'gpt-6-astra':openai(10,50,1,12.5,{input:20,output:75,cacheRead:2,cacheWrite:25}),
  'gpt-6.1-sol':openai(2,10,.1,2.5,{input:4,output:15,cacheRead:.2,cacheWrite:5}),
  'gpt-6-sol':openai(2,10,.2,2.5,{input:4,output:15,cacheRead:.4,cacheWrite:5}),
  'gpt-6-luna':openai(.1,.5,.01,.125,{input:.2,output:.75,cacheRead:.02,cacheWrite:.25}),
  'gpt-5.6-sol':openai(5,30,.5,6.25,{input:10,output:45,cacheRead:1,cacheWrite:12.5}),
  'gpt-5.6-terra':openai(2,12,.2,2.5,{input:4,output:18,cacheRead:.4,cacheWrite:5}),
  'gpt-5.6-luna':openai(.2,1.2,.02,.25,{input:.4,output:1.8,cacheRead:.04,cacheWrite:.5}),
  'gpt-5.5':openai(5,30,.5,undefined,{input:10,output:45,cacheRead:1}),
  'gpt-5.5-pro':openai(30,180,undefined,undefined,{input:60,output:270}),
  'gpt-5.4':openai(2.5,15,.25,undefined,{input:5,output:22.5,cacheRead:.5}),
  'gpt-5.4-pro':openai(30,180,undefined,undefined,{input:60,output:270}),
  'gpt-5.4-mini':openai(.75,4.5,.075),
  'gpt-5.4-nano':openai(.2,1.25,.02),
  'gpt-5.3-codex':openai(1.75,14,.175),
  'gpt-5.2-codex':openai(1.75,14,.175),
  'gpt-5.2':openai(1.75,14,.175),
  'gpt-5.2-pro':openai(21,168),
  'gpt-5.1-codex':openai(1.25,10,.125),
  'gpt-5.1-codex-max':openai(1.25,10,.125),
  'gpt-5.1-codex-mini':openai(.25,2,.025),
  'gpt-5.1':openai(1.25,10,.125),
  'gpt-5-codex':openai(1.25,10,.125),
  'gpt-5':openai(1.25,10,.125),
  'gpt-5-mini':openai(.25,2,.025),
  'gpt-5-nano':openai(.05,.4,.005),
  'gpt-5-pro':openai(15,120),
  'codex-mini-latest':openai(1.5,6,.375),
  'gpt-4.1':openai(2,8,.5),
  'gpt-4.1-mini':openai(.4,1.6,.1),
  'gpt-4.1-nano':openai(.1,.4,.025),
  'gpt-4o':openai(2.5,10,1.25),
  'gpt-4o-mini':openai(.15,.6,.075),
  'o3':openai(2,8,.5),
  'o3-pro':openai(20,80),
  'o4-mini':openai(1.1,4.4,.275),
  'grok-4.7':xai(2,6,.5,200000,{input:4,output:12,cacheRead:1}),
  'grok-4.6':xai(2,6,.5,200000,{input:4,output:12,cacheRead:1}),
  'grok-4.5':xai(2,6,.3,200000,{input:4,output:12,cacheRead:.6}),
  'grok-4':xai(3,15),
  'grok-code-fast-1':xai(1,2,.2,200000,{input:2,output:4,cacheRead:.4}),
  'grok-build-0.1':xai(1,2,.2,200000,{input:2,output:4,cacheRead:.4})
}
const CATEGORIES=['input','output','cacheRead','cacheWrite'] as const
const GEMINI_EFFORT_SUFFIX=/-(?:low|medium|high|extra-high|extra|xhigh|max)$/
const emptyParts=():CostParts=>({input:{min:0,max:0},output:{min:0,max:0},cacheRead:{min:0,max:0},cacheWrite:{min:0,max:0}})
const valid=(value:TokenCounts):boolean=>!!value && [...CATEGORIES,'total' as const].every(key=>Number.isSafeInteger(value[key]) && value[key]>=0) && CATEGORIES.reduce((sum,key)=>sum+value[key],0)===value.total
export function apiPrice(model:string):Price|undefined {
  const canonical=model.toLowerCase().replace(/^models\/(?=gemini-)/,'').replace(/\[1m\]$/,'').replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/,'')
  if(Object.hasOwn(PRICES,canonical))return PRICES[canonical]
  // Antigravity may append a thinking-effort suffix to a documented Gemini model id; thinking depth does not alter per-token rates.
  if(canonical.startsWith('gemini-')) {
    const base=canonical.replace(GEMINI_EFFORT_SUFFIX,'')
    if(base!==canonical && Object.hasOwn(PRICES,base))return PRICES[base]
  }
  return undefined
}

/** Prices native per-model counters. Legacy fallback is explicitly a current-model simulation. */
export function estimateApiCost(usage:TokenUsage,simulationModel?:string):ApiCostEstimate {
  const result:ApiCostEstimate={models:[],parts:emptyParts(),total:{min:0,max:0},unpricedTokens:0,simulation:false,partial:usage.partial===true}
  if(!valid(usage)){result.invalid=true;return result}
  let entries=Object.entries(usage.byModel ?? {})
  if(!entries.length && simulationModel){entries=[[simulationModel,usage]];result.simulation=true}
  const totals=Object.fromEntries(CATEGORIES.map(key=>[key,0])) as Record<typeof CATEGORIES[number],number>
  for(const [,tokens] of entries) {
    if(!valid(tokens)){result.invalid=true;return result}
    for(const key of CATEGORIES)totals[key]+=tokens[key]
  }
  if(CATEGORIES.some(key=>totals[key]>usage[key])){result.invalid=true;return result}
  result.unpricedTokens=usage.total-CATEGORIES.reduce((sum,key)=>sum+totals[key],0)
  for(const [model,tokens] of entries) {
    const price=apiPrice(model)
    if(!price){result.unpricedTokens+=tokens.total;continue}
    // Do not invent an undocumented long-context rate for a legacy model.
    if(price.threshold && !price.long && tokens.input+tokens.cacheRead+tokens.cacheWrite>price.threshold){result.unpricedTokens+=tokens.total;continue}
    const longContextUnknown=!!price.long && !!price.threshold && tokens.input+tokens.cacheRead+tokens.cacheWrite>price.threshold
    const maximum=longContextUnknown?price.long!:price.rates,parts=emptyParts()
    for(const key of CATEGORIES) {
      const low=price.rates[key],high=key==='cacheWrite'?maximum.cacheWriteLong ?? maximum.cacheWrite:maximum[key]
      if(low===undefined || high===undefined){result.unpricedTokens+=tokens[key];continue}
      parts[key]={min:tokens[key]*low/1e6,max:tokens[key]*high/1e6}
      result.parts[key].min+=parts[key].min;result.parts[key].max+=parts[key].max
      result.total.min+=parts[key].min;result.total.max+=parts[key].max
    }
    result.models.push({model,tokens,parts,price,longContextUnknown,cacheDurationUnknown:tokens.cacheWrite>0 && price.rates.cacheWriteLong!==undefined})
  }
  if(result.unpricedTokens)result.partial=true
  return result
}
