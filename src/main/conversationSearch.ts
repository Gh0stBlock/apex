import {constants} from 'node:fs'
import {open} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {setImmediate as yieldTurn} from 'node:timers/promises'
import {normalizeEntry} from '../shared/transcript'
import {visibleProjectPrompt} from '../shared/projects'
import {conversationSearchText,searchSnippet,type ConversationSearchHit,type ConversationSearchPage} from '../shared/conversationSearch'
import type {Item,SessionSummary} from '../shared/types'

type Format='claude'|'codex'|'journal'
interface Document {itemId?:string;kind:'user'|'text';text:string}
interface Source {files:{path:string;format:Format}[];items?:Item[]}
interface Cached {stamp:string;documents:Document[];limited:boolean;chars:number}
const MAX_FILE=16*1024*1024,MAX_CHARS=1024*1024,MAX_CACHE_CHARS=16*1024*1024
function visiblePatches(raw:any,format:Format):any[] {
  let patches:any[]=[]
  if(format==='journal')patches=Array.isArray(raw)?raw:[]
  else if(format==='claude')patches=normalizeEntry(raw)
  else {
    const payload=raw?.payload
    if(raw?.type==='response_item' && payload?.type==='message' && ['user','assistant'].includes(payload.role)) {
      const text=Array.isArray(payload.content)?payload.content.filter((block:any)=>['input_text','output_text','text'].includes(block?.type) && typeof block.text==='string').map((block:any)=>block.text).join('\n\n'):''
      const visible=payload.role==='user'?visibleProjectPrompt(text):text
      if(visible && !/^<(?:environment_context|user_instructions|system-reminder|local-command-caveat)>/.test(visible))patches=[{id:typeof payload.id==='string'?payload.id:undefined,kind:payload.role==='user'?'user':'text',text:visible}]
    }else if(raw?.type==='event_msg' && ['user_message','agent_message'].includes(payload?.type) && typeof payload.message==='string')patches=[{kind:payload.type==='user_message'?'user':'text',text:visibleProjectPrompt(payload.message)}]
  }
  return patches
}

/** On-demand, bounded, memory-only visible-text index. No tools, reasoning, images or model calls. */
export class ConversationSearch {
  private cache=new Map<string,Cached>()
  private chars=0
  constructor(private deps:{summaries:()=>SessionSummary[];source:(id:string)=>Source|undefined}){}
  private latest=new Map<string,{stamp:string;text?:string}>()
  /** Cached visible text already in memory (zero disk I/O), used to enrich AI search candidates. */
  cachedText(id:string,maxChars=4000):string {
    const source=this.deps.source(id)
    if(!source)return ''
    const parts:string[]=[]
    let len=0
    const push=(text:string)=>{
      const clean=text.trim()
      if(!clean || len>=maxChars)return
      const slice=clean.slice(0,maxChars-len)
      parts.push(slice)
      len+=slice.length+1
    }
    for(const item of source.items ?? [])if((item.kind==='user' || item.kind==='text') && item.text)push(item.text)
    for(const {path,format} of source.files.slice(0,2)) {
      const cached=this.cache.get(`${format}:${path}`)
      if(cached){for(const doc of cached.documents)push(doc.text)}
      else {const reply=this.latest.get(path)?.text;if(reply)push(reply)}
    }
    return parts.join('\n')
  }
  /** A short visible assistant update for group rows, including retired worktrees. */
  async latestReply(id:string):Promise<string|undefined> {
    const source=this.deps.source(id)
    if(!source)return
    const excerpt=(text:string)=>text.replace(/\s+/g,' ').trim().slice(0,240)
    for(const item of (source.items ?? []).slice().reverse())if(item.kind==='text' && item.text.trim())return excerpt(item.text)
    for(const {path,format} of source.files) {
      const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW).catch(()=>undefined)
      if(!file)continue
      try {
        const info=await file.stat()
        if(!info.isFile())continue
        const stamp=`${info.ino}:${info.size}:${info.mtimeMs}`
        const cached=this.latest.get(path)
        if(cached?.stamp===stamp){if(cached.text)return cached.text;continue}
        const size=Math.min(info.size,128*1024),start=info.size-size,buf=Buffer.alloc(size)
        const {bytesRead}=await file.read(buf,0,size,start)
        const lines=buf.toString('utf8',0,bytesRead).split('\n')
        let text:string|undefined
        for(let i=lines.length-1;i>=(start?1:0) && !text;i--){
          let raw:any
          try{raw=JSON.parse(lines[i])}catch{continue}
          const item=visiblePatches(raw,format).findLast(p=>p?.kind==='text' && typeof p.text==='string' && p.text.trim())
          if(item)text=excerpt(item.text)
        }
        this.latest.set(path,{stamp,text})
        if(this.latest.size>256)this.latest.delete(this.latest.keys().next().value!)
        if(text)return text
      }catch{ /* Optional local history can disappear during a handover. */ }
      finally{await file.close()}
    }
  }
  private async documents(path:string,format:Format,signal:AbortSignal):Promise<Cached> {
    const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW)
    try {
      const info=await file.stat()
      if(!info.isFile())throw Error('Historique indisponible.')
      const key=`${format}:${path}`,stamp=`${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`,cached=this.cache.get(key)
      if(cached?.stamp===stamp){this.cache.delete(key);this.cache.set(key,cached);return cached}
      const start=Math.max(0,info.size-MAX_FILE),documents=new Map<string,Document>()
      let first=start>0,limited=start>0,chars=0,count=0
      const bytes=Buffer.alloc(Math.min(info.size,MAX_FILE))
      let length=0
      while(length<bytes.length) {if(signal.aborted)throw Error('Recherche annulée.');const read=await file.read(bytes,length,Math.min(256*1024,bytes.length-length),start+length);if(!read.bytesRead)break;length+=read.bytesRead}
      for(const line of bytes.subarray(0,length).toString('utf8').split('\n')) {
        if(signal.aborted)throw Error('Recherche annulée.')
        if(first){first=false;continue}
        if(++count%100===0)await yieldTurn()
        if(line.length>2*1024*1024){limited=true;continue}
        let raw:any;try {raw=JSON.parse(line)}catch {continue}
        const patches=visiblePatches(raw,format)
        for(const patch of patches) {
          const existing=typeof patch?.id==='string'?documents.get(patch.id):undefined
          const kind=patch?.kind ?? existing?.kind
          if(!['user','text'].includes(kind)){if(existing){chars-=existing.text.length;documents.delete(patch.id)}continue}
          if(typeof patch?.text!=='string' || !patch.text.trim())continue
          const text=patch.text.slice(0,format==='codex'?60000:20000),id=typeof patch.id==='string'?patch.id:`text:${kind}:${createHash('sha256').update(text).digest('hex')}`
          if(existing)chars-=existing.text.length
          documents.delete(id);documents.set(id,{kind,text,...(typeof patch.id==='string'?{itemId:patch.id}:{})});chars+=text.length
          while(chars>MAX_CHARS || documents.size>6000){const oldest=documents.keys().next().value!;chars-=documents.get(oldest)!.text.length;documents.delete(oldest);limited=true}
        }
      }
      const after=await file.stat(),result:Cached={stamp,documents:[...documents.values()],limited:limited || after.size!==info.size || after.mtimeMs!==info.mtimeMs,chars}
      if(after.size===info.size && after.mtimeMs===info.mtimeMs) {
        const previous=this.cache.get(key);if(previous)this.chars-=previous.chars
        this.cache.delete(key);this.cache.set(key,result);this.chars+=chars
        while(this.chars>MAX_CACHE_CHARS || this.cache.size>128){const oldest=this.cache.keys().next().value!,entry=this.cache.get(oldest)!;this.chars-=entry.chars;this.cache.delete(oldest)}
      }
      return result
    }finally{await file.close()}
  }
  async search(query:unknown,options:{archived?:boolean;cursor?:string}={},signal:AbortSignal=new AbortController().signal):Promise<ConversationSearchPage> {
    if(typeof query!=='string' || query.length>300 || !options || typeof options!=='object')throw Error('Recherche invalide.')
    const normalized=conversationSearchText(query),terms=normalized.split(/\s+/).filter(Boolean)
    if(!terms.length)return {hits:[],checked:0,total:0,limited:false}
    const sessions=this.deps.summaries().filter(summary=>summary.archived===(options.archived===true)).sort((a,b)=>a.id.localeCompare(b.id))
    const scope=createHash('sha256').update(`${normalized}:${options.archived===true}:${sessions.map(summary=>`${summary.id}:${summary.accountId}:${summary.provider}`).join('|')}`).digest('hex')
    let offset=0
    if(options.cursor!==undefined) {
      if(typeof options.cursor!=='string' || options.cursor.length>1024)throw Error('Suite de recherche invalide.')
      const cursor=JSON.parse(Buffer.from(options.cursor,'base64url').toString('utf8'))
      if(cursor.scope!==scope || !Number.isSafeInteger(cursor.offset) || cursor.offset<0 || cursor.offset>sessions.length)throw Error('La liste a changé. Relance la recherche.')
      offset=cursor.offset
    }
    const hits:ConversationSearchHit[]=[],deadline=Date.now()+2500
    let checked=offset,limited=false
    for(;checked<sessions.length;checked++) {
      if(signal.aborted)throw Error('Recherche annulée.')
      if(checked>offset && (Date.now()>deadline || hits.length>=100))break
      const summary=sessions[checked],source=this.deps.source(summary.id)
      if(!source)continue
      let found:Document|undefined
      const match=(document:Document)=>{const text=conversationSearchText(document.text);return terms.every(term=>text.includes(term))}
      for(const item of source.items ?? [])if((item.kind==='user' || item.kind==='text') && match(item)){found={kind:item.kind,itemId:item.id,text:item.text};break}
      for(const file of source.files.slice(0,3)) {
        if(found)break
        try {const result=await this.documents(file.path,file.format,signal);limited ||=result.limited;found=result.documents.find(match)}catch {if(signal.aborted)throw Error('Recherche annulée.');limited=true}
      }
      if(found)hits.push({sessionId:summary.id,itemId:found.itemId,kind:found.kind,snippet:searchSnippet(found.text,query),anchor:found.text.slice(0,200)})
    }
    const current=new Map(this.deps.summaries().map(summary=>[summary.id,summary]))
    return {hits:hits.filter(hit=>{const now=current.get(hit.sessionId),before=sessions.find(summary=>summary.id===hit.sessionId);return now && now.archived===(options.archived===true) && now.accountId===before?.accountId}),checked,total:sessions.length,limited,...(checked<sessions.length?{cursor:Buffer.from(JSON.stringify({scope,offset:checked})).toString('base64url')}:{})}
  }
}
