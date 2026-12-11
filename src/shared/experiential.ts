import {EFFORTS,type Account,type Effort,type ModelOption} from './types'

export const EXPERIENTIAL_ORIGIN='https://api.experientiallabs.ai'
export const EXPERIENTIAL_CONSOLE='https://platform.experientiallabs.ai/credits'
export const EXPERIENTIAL_KEYS='https://platform.experientiallabs.ai/settings/api-keys'
const slug=(value:unknown):value is string=>typeof value==='string' && /^[a-z0-9][a-z0-9._-]{0,139}(?::free)?$/.test(value)
const text=(value:unknown,fallback:string)=>typeof value==='string'?value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,'').slice(0,120):fallback
const tokens=(value:unknown):value is number=>Number.isSafeInteger(value) && Number(value)>=4096 && Number(value)<=2_000_000
const money=(value:unknown):value is number=>typeof value==='number' && Number.isFinite(value) && value>=0 && value<=1e12

/** Intersect authenticated grants with catalog chat/tool capabilities. Promotions get a separate free-only slug. */
export function experientialModels(grants:unknown,catalog:any):ModelOption[] {
  const rows=(grants as any)?.data
  if(!Array.isArray(rows) || !Array.isArray(catalog?.models))throw Error('Catalogue Experiential illisible.')
  const allowed=new Set(rows.slice(0,3000).map((row:any)=>row?.id).filter(slug)),out:ModelOption[]=[],seen=new Set<string>()
  const promotions=Array.isArray(catalog.promotions)?catalog.promotions:[]
  for(const entry of catalog.models.slice(0,3000)) {
    const m=entry?.model,id=m?.slug
    if(!slug(id) || id.includes(':') || seen.has(id) || (!allowed.has(id) && !allowed.has(`${id}:free`)) || m.status!=='active' || !Array.isArray(m.input_modalities) || !m.input_modalities.includes('text') || !Array.isArray(m.output_modalities) || !m.output_modalities.includes('text') || m.supported_params?.tools!==true || !tokens(m.context_window) || !tokens(m.max_input_tokens) || m.max_input_tokens>m.context_window)continue
    const routes=(Array.isArray(entry.providers)?entry.providers:[]).filter((p:any)=>p?.status==='active' && p.routable!==false && p.available_to_org!==false && p.capabilities?.supports_tools===true && p.capabilities?.supports_streaming===true)
    if(!routes.length)continue
    const sets=routes.map((r:any)=>Array.isArray(r.capabilities.supported_reasoning_efforts)?r.capabilities.supported_reasoning_efforts:[])
    const efforts=EFFORTS.filter(e=>sets.every((values:string[])=>values.includes(e)))
    const preferred=routes[0].capabilities.reasoning_default_effort as Effort
    const option:ModelOption={value:id,label:text(m.display_name,id),contextLength:m.context_window,maxInputTokens:m.max_input_tokens,inputModalities:m.input_modalities.filter((x:unknown)=>x==='text'||x==='image'),efforts,defaultEffort:efforts.includes(preferred)?preferred:efforts.includes('high')?'high':efforts[0],description:`${Math.round(m.context_window/1000)}K · ${m.input_modalities.includes('image')?'Text + images':'Text'} · Standard API route`}
    const free=allowed.has(`${id}:free`) || promotions.some((p:any)=>p?.free===true && p.display_only!==true && (p.listed_slugs ?? p.slugs)?.includes(id))
    if(free)out.push({...option,value:`${id}:free`,label:`${option.label} · Free only`,description:`${option.description} · Stops at the free limit`})
    if(allowed.has(id))out.push(option)
    seen.add(id)
  }
  const priority=['glm-5.3-uncensored:free','glm-5.3-flash-uncensored','deepseek-v4.1-flash-uncensored']
  return out.sort((a,b)=>(priority.indexOf(a.value)<0?999:priority.indexOf(a.value))-(priority.indexOf(b.value)<0?999:priority.indexOf(b.value)))
}
export function experientialBalance(payload:any):Account['apiBalance'] {
  const c=payload?.data
  return money(c?.total_credits) && money(c?.total_usage)?{availableUsd:c.total_credits-c.total_usage,usageUsd:c.total_usage,updatedAt:Date.now()}:undefined
}
export function experientialLimits(payload:any,rates?:any):Account['apiKeyLimits'] {
  const k=payload?.data
  if(!k || typeof k!=='object' || Array.isArray(k))return undefined
  const rate=rates?.data ?? rates,finiteRate=(v:unknown)=>v===null?null:Number.isSafeInteger(v) && Number(v)>=0?Number(v):undefined
  return {dailyLimitUsd:k.limit===null?null:money(k.limit)?k.limit:undefined,dailyRemainingUsd:k.limit_remaining===null?null:money(k.limit_remaining)?k.limit_remaining:undefined,dailyUsageUsd:money(k.usage)?k.usage:undefined,requestsPerMinute:finiteRate(rate?.requests_per_minute),tokensPerMinute:finiteRate(rate?.tokens_per_minute),updatedAt:Date.now()}
}
// The CLI's [1m] suffix takes precedence over MAX_CONTEXT_TOKENS. Use the exact slug and safe input pin.
export function experientialCliModel(option:ModelOption):string {return option.value}
export function experientialContext(option:ModelOption):number {
  const max=option.maxInputTokens
  if(!tokens(max))throw Error('Contexte Experiential non vérifié. Vérifie ce compte dans Réglages.')
  return max>=50000?Math.floor(max/50000)*50000:max
}
