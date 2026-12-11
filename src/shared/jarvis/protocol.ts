// apex-voice helper protocol, version 1 (spec 6.2). Pure validation, no I/O.
import type {JarvisEngine,JarvisSound} from './types'

export const HELPER_PROTOCOL=1
export const MAX_LINE_BYTES=64*1024

export type HelperRequest =
  | {type:'start';engine:JarvisEngine;locale:'fr-FR';pauseDuringCalls:boolean;modelsDir:string;vadSilence?:number}
  | {type:'stop'}
  | {type:'speak';id:string;text:string;voice?:string}
  | {type:'cancelSpeech'}
  | {type:'sound';name:JarvisSound}
  | {type:'summarize';id:string;text:string}
  | {type:'interpret';id:string;text:string}

type HelperErrorCode='microphoneDenied'|'speechDenied'|'speechUnavailable'|'localeMissing'|'modelMissing'|'audioFailed'|'badRequest'

export type HelperEvent =
  | {type:'ready';protocol:1;engine:JarvisEngine;engineReason?:string;speech:'available'|'unavailable';localeInstalled:boolean;model:'available'|'unavailable'}
  | {type:'listening';on:boolean}
  | {type:'speechStart';at:number}
  | {type:'speechEnd';at:number}
  | {type:'partial';text:string}
  | {type:'utterance';id:string;text:string;startedAt:number;endedAt:number;echo:boolean}
  | {type:'speaking';id:string;state:'started'|'finished'|'cancelled';startedAt:number;endedAt?:number}
  | {type:'summary';id:string;text:string|null}
  | {type:'interpretation';id:string;isCommand:boolean;command:string}
  | {type:'micBusy';busy:boolean;apps:string[]}
  | {type:'stats';drops:number;rebuilds:number}
  | {type:'error';code:HelperErrorCode;detail?:string}
  | {type:'installProgress';bytes:number;total:number}
  | {type:'installDone';ok:boolean;detail?:string}

const ERROR_CODES:HelperErrorCode[]=['microphoneDenied','speechDenied','speechUnavailable','localeMissing','modelMissing','audioFailed','badRequest']
const isNum=(value:unknown):value is number=>typeof value==='number' && Number.isFinite(value)
const isStr=(value:unknown,max:number):value is string=>typeof value==='string' && value.length<=max
const isId=(value:unknown):value is string=>typeof value==='string' && value.length>0 && value.length<=64
const isEngine=(value:unknown):value is JarvisEngine=>value==='parakeet' || value==='apple'
const detail=(value:unknown):string|undefined=>typeof value==='string'?value.slice(0,300):undefined

/** Parses one helper stdout line. Returns null for malformed, oversized or unknown lines. */
export function parseHelperLine(line:string):HelperEvent|null {
  if(line.length>MAX_LINE_BYTES)return null
  let raw:unknown
  try{raw=JSON.parse(line)}catch{return null}
  if(!raw || typeof raw!=='object' || Array.isArray(raw))return null
  const v=raw as Record<string,unknown>
  switch(v.type) {
    case 'ready':
      if(v.protocol!==HELPER_PROTOCOL)return null
      return {type:'ready',protocol:1,engine:isEngine(v.engine)?v.engine:'parakeet',...(detail(v.engineReason)?{engineReason:detail(v.engineReason)}:{}),
        speech:v.speech==='available'?'available':'unavailable',localeInstalled:v.localeInstalled===true,model:v.model==='available'?'available':'unavailable'}
    case 'listening':return typeof v.on==='boolean'?{type:'listening',on:v.on}:null
    case 'speechStart':case 'speechEnd':return isNum(v.at)?{type:v.type,at:v.at}:null
    case 'partial':return isStr(v.text,4000)?{type:'partial',text:v.text}:null
    case 'utterance':
      if(!isId(v.id) || !isStr(v.text,8000) || !isNum(v.startedAt) || !isNum(v.endedAt) || typeof v.echo!=='boolean')return null
      if(v.endedAt<v.startedAt || v.endedAt-v.startedAt>120_000)return null
      return {type:'utterance',id:v.id,text:v.text,startedAt:v.startedAt,endedAt:v.endedAt,echo:v.echo}
    case 'speaking':
      if(!isId(v.id) || !['started','finished','cancelled'].includes(v.state as string) || !isNum(v.startedAt))return null
      return {type:'speaking',id:v.id,state:v.state as 'started'|'finished'|'cancelled',startedAt:v.startedAt,...(isNum(v.endedAt)?{endedAt:v.endedAt}:{})}
    case 'summary':
      if(!isId(v.id))return null
      return {type:'summary',id:v.id,text:typeof v.text==='string'?v.text.slice(0,1000):null}
    case 'interpretation':
      if(!isId(v.id) || typeof v.isCommand!=='boolean' || !isStr(v.command,2000))return null
      return {type:'interpretation',id:v.id,isCommand:v.isCommand,command:v.command}
    case 'micBusy':
      if(typeof v.busy!=='boolean')return null
      return {type:'micBusy',busy:v.busy,apps:Array.isArray(v.apps)?v.apps.filter((app):app is string=>typeof app==='string').slice(0,5).map(app=>app.slice(0,80)):[]}
    case 'stats':return isNum(v.drops) && isNum(v.rebuilds)?{type:'stats',drops:v.drops,rebuilds:v.rebuilds}:null
    case 'error':
      if(!ERROR_CODES.includes(v.code as HelperErrorCode))return null
      return {type:'error',code:v.code as HelperErrorCode,...(detail(v.detail)?{detail:detail(v.detail)}:{})}
    case 'installProgress':return isNum(v.bytes) && isNum(v.total)?{type:'installProgress',bytes:Math.max(0,v.bytes),total:Math.max(0,v.total)}:null
    case 'installDone':return typeof v.ok==='boolean'?{type:'installDone',ok:v.ok,...(detail(v.detail)?{detail:detail(v.detail)}:{})}:null
    default:return null
  }
}

export function encodeRequest(request:HelperRequest):string {
  const line=JSON.stringify(request)
  if(line.length>MAX_LINE_BYTES)throw new Error('Jarvis request too large')
  return line+'\n'
}
