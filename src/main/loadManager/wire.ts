import {isAbsolute} from 'node:path'

/** What a wrapper says of its command. Names of variables only: no value ever comes here. */
export interface LoadRequest {
  pid:number
  tool:string
  cwd:string
  args:string[]
  names:string[]
  /** Said instead of the arguments by the note of a command that runs without the queue: they never reach the disk. */
  kind?:string
  conversation?:string
  /** Codex runs every conversation of an account in one process: only its thread tells them apart. */
  thread?:string
  /** Known from an earlier connection: the queue restarted while it waited. */
  job?:{id:string;askedAt:number;again:boolean}
  macOnly:boolean
}
export const REQUEST_LIMIT=2*1024*1024
const ID=/^[\w-]{1,80}$/
export const unescapeWire=(value:string):string=>value.replace(/%(25|0A|0D)/g,(_,code:string)=>code==='25'?'%':code==='0A'?'\n':'\r')
/** Null when it is not a request: nothing is guessed, the wrapper is told to go on without the queue. */
export function loadRequest(lines:readonly string[]):LoadRequest|null {
  if(lines[0]!=='apex 1')return null
  const args:string[]=[],one=new Map<string,string>()
  for(const line of lines.slice(1)) {
    const at=line.indexOf(' '),key=at<0?line:line.slice(0,at),value=at<0?'':line.slice(at+1)
    if(key==='arg')args.push(unescapeWire(value))
    else one.set(key,value)
  }
  const pid=Number(one.get('pid')),cwd=unescapeWire(one.get('cwd') ?? ''),tool=one.get('tool') ?? ''
  if(!Number.isSafeInteger(pid) || pid<2 || !isAbsolute(cwd) || !/^[\w-]{1,40}$/.test(tool))return null
  const [id,askedAt,again]=(one.get('job') ?? '').split(' '),conversation=one.get('conversation') ?? '',thread=one.get('thread') ?? ''
  return {
    pid,tool,cwd,args,names:(one.get('names') ?? '').split(' ').filter(name=>/^\w+$/.test(name)),macOnly:one.has('stay'),
    ...(ID.test(conversation)?{conversation}:{}),...(ID.test(thread)?{thread}:{}),
    ...(id && ID.test(id) && /^\d{12,14}$/.test(askedAt ?? '')?{job:{id,askedAt:Number(askedAt),again:again==='1'}}:{}),...(one.has('kind')?{kind:one.get('kind')}:{})
  }
}
