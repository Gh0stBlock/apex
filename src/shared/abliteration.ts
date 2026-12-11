import type {Account,Effort,ModelOption} from './types'

export const ABLITERATION_ORIGIN='https://api.abliteration.ai'
export const ABLITERATION_CONSOLE='https://abliteration.ai/console'
export const ABLITERATION_EFFORTS:Effort[]=['low','high','max']
export const isAbliterationModel=(value:unknown):value is string=>typeof value==='string' && /^abliterated-[a-z0-9-]{1,100}$/.test(value)

/** The public endpoint reports credited total and finalized consumption, not a net wallet field. */
export function abliterationBalance(payload:unknown,updatedAt=Date.now()):Account['apiBalance'] {
  const data=(payload as {data?:{total_credits?:unknown;total_usage?:unknown}})?.data
  const amount=(v:unknown):v is number=>typeof v==='number' && Number.isFinite(v) && v>=0 && v<=1e12
  if(!amount(data?.total_credits) || !amount(data?.total_usage) || !Number.isFinite(updatedAt))return undefined
  return {availableUsd:data.total_credits-data.total_usage,usageUsd:data.total_usage,totalCreditsUsd:data.total_credits,updatedAt}
}

/** Only explicitly available, ready project models. A locked catalog row is not an entitlement. */
export function abliterationModels(payload:unknown):ModelOption[] {
  const rows=(payload as {data?:unknown})?.data
  if(!Array.isArray(rows))throw Error('Catalogue Abliteration illisible.')
  const seen=new Set<string>(),models:ModelOption[]=[]
  for(const row of rows.slice(0,128)) {
    if(!row || !isAbliterationModel(row.id) || seen.has(row.id) || row.is_ready!==true || row.access?.available!==true || row.access?.locked===true || !Array.isArray(row.input_modalities) || !row.input_modalities.includes('text'))continue
    if(!Number.isSafeInteger(row.context_length) || row.context_length<4096 || row.context_length>2_000_000)continue
    const label=typeof row.display_name==='string'?row.display_name:typeof row.name==='string'?row.name:row.id
    models.push({value:row.id,label:label.replace(/[\u0000-\u001f\u007f]/g,'').slice(0,100),contextLength:row.context_length,inputModalities:row.input_modalities.filter((x:unknown)=>typeof x==='string').slice(0,8),efforts:[...ABLITERATION_EFFORTS],defaultEffort:'high',description:`${row.context_length>=1_000_000?'1M':`${Math.round(row.context_length/1024)}K`} · ${row.input_modalities.includes('image')?'Text + images':'Text'}`})
    seen.add(row.id)
  }
  const priority=['abliterated-model-large-flash','abliterated-model-large-v2','abliterated-model']
  return models.sort((a,b)=>(priority.includes(a.value)?priority.indexOf(a.value):99)-(priority.includes(b.value)?priority.indexOf(b.value):99))
}

export function abliterationCliModel(model:ModelOption):string {
  return `${model.value}${(model.contextLength ?? 0)>=1_000_000?'[1m]':''}`
}
