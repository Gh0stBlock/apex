import type {Item} from './types'
import type {TokenUsage} from './tokenUsage'

export interface ResponseModelEvidence {models:string[];scope:'response'|'turn'|'configured'|'unknown'}
const valid=(value:unknown):value is string=>typeof value==='string' && /^[a-z\d][\w./:+\[\]-]{0,159}$/i.test(value)
const unique=(models:unknown[])=>[...new Set(models.filter(valid))].slice(0,16)
/** Prefer main assistant-message identities. Whole-turn accounting can include subagents, so label it separately. */
export function responseModels(items:readonly Item[],usage?:TokenUsage,engineModel?:string):ResponseModelEvidence {
  const direct=unique(items.flatMap(item=>item.kind==='text' && item.model?[item.model]:[]))
  if(direct.length)return {models:direct,scope:'response'}
  const streamed=unique(items.flatMap(item=>item.kind==='usage' && !item.wholeTurn?Object.keys(item.usage.byModel ?? {}):[]))
  if(streamed.length)return {models:streamed,scope:'response'}
  const counted=unique(Object.keys(usage?.byModel ?? {}))
  return counted.length?{models:counted,scope:usage?.includesSubagents?'turn':'response'}:valid(engineModel)?{models:[engineModel],scope:'configured'}:{models:[],scope:'unknown'}
}
