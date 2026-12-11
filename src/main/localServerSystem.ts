import {execFile} from 'node:child_process'
import {basename} from 'node:path'

export interface ServerProcess {pid:number;ppid:number;started:string;command:string}
export interface ServerListener {pid:number;port:number;cwd:string}
export interface LocalServerSystem {processes:Map<number,ServerProcess>;listeners:ServerListener[]}

function run(bin:string,args:string[],emptyExitOne=false):Promise<string> {
  return new Promise((resolve,reject)=>execFile(bin,args,{timeout:4000,maxBuffer:4*1024*1024,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LC_ALL:'C'}},(error,stdout,stderr)=>{
    const empty=emptyExitOne && error?.code===1 && !stdout.trim() && !stderr.trim()
    if((error && !empty) || stderr.trim())reject(Error('Local process observation unavailable'))
    else resolve(stdout)
  }))
}
export function serverProcessList(text:string):Map<number,ServerProcess> {
  const processes=new Map<number,ServerProcess>()
  for(const line of text.split('\n')) {
    const match=/^\s*(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(line)
    if(match)processes.set(Number(match[1]),{pid:Number(match[1]),ppid:Number(match[2]),started:match[3].replace(/\s+/g,' '),command:basename(match[4]).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,'').slice(0,80)})
  }
  return processes
}
export function serverListenerList(text:string):{pid:number;port:number}[] {
  const entries=new Map<string,{pid:number;port:number}>();let pid=0
  for(const line of text.split('\n')) {
    if(/^p\d+$/.test(line))pid=Number(line.slice(1))
    if(!pid || !line.startsWith('n'))continue
    const match=/^(?:\*|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d+)$/.exec(line.slice(1))
    const port=Number(match?.[1])
    if(match && port>=1 && port<=65535)entries.set(`${pid}:${port}`,{pid,port})
  }
  return [...entries.values()]
}
export function serverWorkingDirectories(text:string):Map<number,string> {
  const paths=new Map<number,string>();let pid=0
  for(const line of text.split('\n')) {
    if(/^p\d+$/.test(line))pid=Number(line.slice(1))
    else if(pid && line.startsWith('n/'))paths.set(pid,line.slice(1))
  }
  return paths
}
/** OS metadata only: no command arguments, environment, HTTP requests, port scans or process signals. */
export async function readLocalServerSystem():Promise<LocalServerSystem> {
  if(process.platform!=='darwin')throw Error('Local server observation requires macOS')
  const tcp=await run('/usr/sbin/lsof',['-nP','-a','-u',String(process.getuid!()),'-iTCP','-sTCP:LISTEN','-Fpn'],true)
  const listeners=serverListenerList(tcp),pids=[...new Set(listeners.map(listener=>listener.pid))]
  if(!pids.length)return {processes:new Map(),listeners:[]}
  if(pids.length>256)throw Error('Too many local listeners for a bounded observation')
  const [ps,cwdText]=await Promise.all([
    run('/bin/ps',['-A','-o','pid=,ppid=,lstart=,comm=']),
    run('/usr/sbin/lsof',['-a','-p',pids.join(','),'-d','cwd','-Fpn'],true)
  ])
  const paths=serverWorkingDirectories(cwdText)
  const processes=serverProcessList(ps)
  if(!processes.size)throw Error('Process identity could not be verified')
  return {processes,listeners:listeners.map(listener=>({...listener,cwd:paths.get(listener.pid) ?? ''}))}
}
/** Only descendants of an owned conversation process establish launch attribution. */
export function serverProcessOwner(pid:number,processes:ReadonlyMap<number,ServerProcess>,owners:ReadonlyMap<number,string>):string|undefined {
  const seen=new Set<number>();let current=processes.get(pid)?.ppid
  while(current && !seen.has(current) && seen.size<64) {
    const owner=owners.get(current);if(owner)return owner
    seen.add(current);current=processes.get(current)?.ppid
  }
  return undefined
}
