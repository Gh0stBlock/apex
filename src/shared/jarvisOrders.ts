import {REQUEST_ID} from './orchestration'
import {EFFORTS,type Effort} from './types'

/** Reading and moving around: done at once. `order`: anything that sends, starts, stops or changes something, only after a key press. */
export const JARVIS_MORE_ACTIONS=['search','open','overview','browser','order'] as const
export type JarvisMoreAction=(typeof JARVIS_MORE_ACTIONS)[number]

/** Screens a voice may open. The password vault has none, and opening one never changes anything in it. */
export const JARVIS_PLACES=['conversations','archived','projects','project','folder','activity','documents','design','new','browser','accounts','general','modules','safety','about'] as const
export type JarvisPlace=(typeof JARVIS_PLACES)[number]
export const JARVIS_LISTS=['accounts','projects','folders','routines','working'] as const
export type JarvisList=(typeof JARVIS_LISTS)[number]
export const JARVIS_BROWSER_STEPS=['tabs','back','forward','reload','zoom_in','zoom_out','zoom_reset','find','stop_find','new_tab','tab','go'] as const
export type JarvisBrowserStep=(typeof JARVIS_BROWSER_STEPS)[number]

/**
 * What an order needs. Nothing else is possible: no approval, no permission mode, no account of an existing conversation, no
 * fast mode, no deletion, no sign-in, no setting. A field that is not listed is refused.
 */
const ORDERS={
  tell:{ids:true,needs:['text']},
  start:{ids:false,needs:['text'],may:['account','model','effort','project','folder']},
  stop:{ids:true},resume:{ids:true},
  pin:{ids:true},unpin:{ids:true},archive:{ids:true},unarchive:{ids:true},read:{ids:true},unread:{ids:true},
  rename:{ids:true,one:true,needs:['title']},
  folder:{ids:true,needs:['folder']},
  group:{ids:true,needs:['into']},ungroup:{ids:true},
  tune:{ids:true,may:['model','effort']},
  routine:{ids:false,needs:['routine']}
} satisfies Record<string,{ids:boolean;one?:true;needs?:string[];may?:string[]}>
export type JarvisOrderKind=keyof typeof ORDERS
export const JARVIS_ORDERS=Object.keys(ORDERS) as JarvisOrderKind[]
/** These start, feed or stop work, so they count in the hourly limit. */
export const JARVIS_WORK:readonly JarvisOrderKind[]=['tell','start','stop','resume','routine']

export interface JarvisOrder {
  do:JarvisOrderKind
  requestId:string
  ids:string[]
  text?:string;title?:string;folder?:string;into?:string;account?:string;model?:string;effort?:Effort;project?:string;routine?:string
}
export type JarvisMoreRequest=
  |{action:'search';query:string;archived:boolean}
  |{action:'open';place:JarvisPlace;id?:string}
  |{action:'overview';of:JarvisList;fresh:boolean}
  |{action:'browser';step:JarvisBrowserStep;query?:string;tab?:number;url?:string}
  |{action:'order';order:JarvisOrder}

export const MAX_JARVIS_TARGETS=8,MAX_JARVIS_ORDER_TEXT=2000

/** Apex's own browser keeps signed-in sessions, so a voice only opens a preview on this Mac or the front page of these sites. */
const SITES=['github.com','vercel.com','sentry.io','notion.so']
export function jarvisBrowserUrl(value:unknown):string|undefined {
  if(typeof value!=='string' || value.length>300)return
  let url:URL
  try {url=new URL(value)} catch {return}
  if(url.username || url.password || url.search || url.hash)return
  const local=['localhost','127.0.0.1'].includes(url.hostname)
  if(local)return ['http:','https:'].includes(url.protocol)?url.href:undefined
  return url.protocol==='https:' && !url.port && url.pathname==='/' && SITES.some(site=>url.hostname===site || url.hostname===`www.${site}`)?url.href:undefined
}

/** The action and its fields, strictly checked. A string is the reason for a refusal. */
export function jarvisMoreRequest(action:JarvisMoreAction,args:unknown):JarvisMoreRequest|string {
  if(!args || typeof args!=='object' || Array.isArray(args))return 'Demande illisible.'
  const input=args as Record<string,unknown>
  const only=(...fields:string[])=>Object.keys(input).every(key=>fields.includes(key))
  const short=(value:unknown,max=256):value is string=>typeof value==='string' && !!value.trim() && value.length<=max
  const unknown='Champ inconnu dans la demande.'
  switch(action) {
    case 'search':
      if(!only('query','archived'))return unknown
      if(!short(input.query,300))return 'Dis quoi chercher.'
      if(input.archived!==undefined && typeof input.archived!=='boolean')return 'Demande illisible.'
      return {action,query:input.query,archived:input.archived===true}
    case 'open': {
      if(!only('place','id'))return unknown
      const place=input.place as JarvisPlace,wants=place==='project' || place==='folder'
      if(!JARVIS_PLACES.includes(place))return 'Jarvis ne peut pas ouvrir cet écran.'
      if(wants?!short(input.id):input.id!==undefined)return 'Choisis un projet ou un dossier.'
      return {action,place,...(wants?{id:input.id as string}:{})}
    }
    case 'overview':
      if(!only('of','fresh'))return unknown
      if(!JARVIS_LISTS.includes(input.of as JarvisList) || (input.fresh!==undefined && typeof input.fresh!=='boolean') || (input.fresh && input.of!=='accounts'))return 'Liste inconnue.'
      return {action,of:input.of as JarvisList,fresh:input.fresh===true}
    case 'browser': {
      if(!only('step','query','tab','url'))return unknown
      const step=input.step as JarvisBrowserStep
      if(!JARVIS_BROWSER_STEPS.includes(step))return 'Jarvis ne peut pas faire ça dans le navigateur d’Apex.'
      if((step==='find')!==(input.query!==undefined) || (step==='tab')!==(input.tab!==undefined) || (step==='go')!==(input.url!==undefined))return 'Demande illisible.'
      if(step==='find' && !short(input.query,200))return 'Dis quoi chercher dans la page.'
      if(step==='tab' && !(Number.isSafeInteger(input.tab) && (input.tab as number)>0))return 'Choisis un onglet.'
      const url=step==='go'?jarvisBrowserUrl(input.url):undefined
      if(step==='go' && !url)return 'Cette adresse ne s’ouvre pas à la voix dans le navigateur d’Apex.'
      return {action,step,...(step==='find'?{query:input.query as string}:{}),...(step==='tab'?{tab:input.tab as number}:{}),...(url?{url}:{})}
    }
    case 'order': {
      const kind=input.do as JarvisOrderKind
      if(typeof input.do!=='string' || !Object.hasOwn(ORDERS,kind))return 'Jarvis ne peut pas faire ça dans Apex.'
      const rule:{ids:boolean;one?:true;needs?:string[];may?:string[]}=ORDERS[kind],needs=rule.needs ?? [],may=rule.may ?? []
      if(!only('do','request_id',...(rule.ids?['ids']:[]),...needs,...may))return unknown
      if(typeof input.request_id!=='string' || !REQUEST_ID.test(input.request_id))return 'Demande sans identifiant valide.'
      const ids=rule.ids?input.ids:[]
      if(!Array.isArray(ids) || (rule.ids && !ids.length) || ids.length>(rule.one?1:MAX_JARVIS_TARGETS) || !ids.every(id=>short(id)) || new Set(ids).size!==ids.length)
        return rule.one?'Choisis une seule conversation.':`Choisis de 1 à ${MAX_JARVIS_TARGETS} conversations.`
      for(const field of [...needs,...may.filter(name=>input[name]!==undefined)])
        if(!short(input[field],field==='text'?MAX_JARVIS_ORDER_TEXT:field==='title'?80:256))return field==='text'?'Message vide ou trop long.':field==='title'?'Donne un titre de 80 caractères au plus.':'Demande illisible.'
      if(input.effort!==undefined && !(EFFORTS as string[]).includes(input.effort as string) && input.effort!=='ultra')return 'Niveau d’effort inconnu.'
      if(kind==='tune' && input.model===undefined && input.effort===undefined)return 'Choisis un modèle ou un effort.'
      const fields=Object.fromEntries([...needs,...may].filter(name=>input[name]!==undefined).map(name=>[name,input[name]]))
      return {action,order:{do:kind,requestId:input.request_id,ids:ids as string[],...fields}}
    }
  }
}
