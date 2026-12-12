import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process'
import {chmodSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {createServer,type Server} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {stripVTControlCharacters} from 'node:util'

function isOpaqueClaudeAuthQuery(url:URL):boolean {
  if(url.searchParams.has('state') || url.searchParams.has('code_challenge'))return false
  let hasOpaque=false
  for(const [key,value] of url.searchParams.entries()) {
    if(value==='' && /^z-[A-Za-z0-9_-]{16,256}$/.test(key))hasOpaque=true
  }
  return hasOpaque
}

export function subscriptionLoginUrl(text:string):string|undefined {
  for(const value of text.match(/https:\/\/[^\s\u0000-\u0020\u007f<>]+/g) ?? []) {
    try {const url=new URL(value)
      if(url.protocol==='https:' && !url.port && !url.username && !url.password && ((url.hostname==='claude.com' && url.pathname==='/cai/oauth/authorize') || (url.hostname==='claude.ai' && url.pathname==='/oauth/authorize')) && ((url.searchParams.get('state') && url.searchParams.get('code_challenge')) || isOpaqueClaudeAuthQuery(url)))return url.href
    }catch { /* Ignore decoration or non-authorization links. */ }
  }
  return undefined
}

function isManualFallbackLoginUrl(href:string):boolean {
  try {
    const url=new URL(href)
    if(isOpaqueClaudeAuthQuery(url))return true
    const redirect=url.searchParams.get('redirect_uri') ?? ''
    return /\/oauth\/code\/callback(?:[/?#]|$)/.test(redirect)
  }catch {return false}
}

interface CaptureChannel {opener:string;close:()=>void}
function createBrowserCapture(onUrl:(raw:string)=>void):CaptureChannel|null {
  if(process.platform!=='darwin' && process.platform!=='linux')return null
  let dir=''
  let server:Server|null=null
  let closed=false
  const close=()=>{
    if(closed)return
    closed=true
    try{server?.close()}catch{/* ignore */}
    if(dir)try{rmSync(dir,{recursive:true,force:true})}catch{/* ignore */}
  }
  try {
    dir=mkdtempSync(join(tmpdir(),'apex-login-'))
    chmodSync(dir,0o700)
    const sock=join(dir,'s'),opener=join(dir,'open')
    // Static opener forwards only $1 over a 0600 Unix socket in RAM; the URL never touches disk.
    const escapedSock=sock.replace(/'/g,"'\\''")
    writeFileSync(opener,`#!/bin/sh\nprintf '%s' "$1" | /usr/bin/curl -fsS --max-time 5 --unix-socket '${escapedSock}' --data-binary @- http://localhost/ >/dev/null 2>&1\n`,{mode:0o700})
    server=createServer((req,res)=>{
      let body='',tooBig=false
      req.setEncoding('utf8')
      req.on('data',(chunk:string)=>{body+=chunk;if(body.length>16*1024){tooBig=true;req.destroy()}})
      req.on('end',()=>{res.end('ok');if(!tooBig && body)onUrl(body)})
    })
    server.once('error',close)
    server.listen(sock,()=>{try{chmodSync(sock,0o600)}catch{/* ignore */}})
    return {opener,close}
  }catch {close();return null}
}

interface LoginJob {child:ChildProcessWithoutNullStreams;buffer:string;timer:NodeJS.Timeout;fallbackTimer?:NodeJS.Timeout;capture?:CaptureChannel|null;opened:boolean;ready:()=>void;fail:(error:Error)=>void;settled:boolean}
interface Deps {open:(url:string)=>Promise<void>;finished:(id:string,error?:string)=>void;spawn?:typeof spawn;fallbackDelayMs?:number}
/** The official client owns OAuth/callbacks/credentials. Apex only opens its validated authorization URL. */
export class BrowserLogin {
  private jobs=new Map<string,LoginJob>()
  constructor(private deps:Deps){}
  start(id:string,bin:string,cwd:string,env:NodeJS.ProcessEnv,email?:string):Promise<void> {
    if(this.jobs.has(id))return Promise.resolve()
    return new Promise<void>((resolve,reject)=>{
      let job:LoginJob|undefined
      const openOnce=(candidate:string)=>{
        if(!job || this.jobs.get(id)!==job || job.opened)return
        const url=subscriptionLoginUrl(candidate) ?? subscriptionLoginUrl(stripVTControlCharacters(candidate))
        if(!url)return
        job.opened=true
        if(job.fallbackTimer){clearTimeout(job.fallbackTimer);job.fallbackTimer=undefined}
        job.capture?.close();job.capture=null
        const active=job
        void this.deps.open(url).then(()=>{if(this.jobs.get(id)===active)active.ready()}).catch(()=>this.finish(id,active,'Impossible d’ouvrir la connexion Claude dans le navigateur.'))
      }
      // Capture the real $BROWSER URL (automatic localhost callback) without writing it to disk;
      // stdout remains a fallback for older clients or if the client skips $BROWSER.
      const capture=createBrowserCapture(raw=>openOnce(raw))
      const child=(this.deps.spawn ?? spawn)(bin,['--settings','{"disableAllHooks":true}','auth','login','--claudeai',...(email?['--email',email]:[])],{cwd,env:{...env,BROWSER:capture?.opener ?? '/usr/bin/true',DISABLE_AUTOUPDATER:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'},stdio:['pipe','pipe','pipe']}) as ChildProcessWithoutNullStreams
      job={child,buffer:'',timer:setTimeout(()=>this.finish(id,job!,'La connexion a expiré. Réessaie.'),15*60*1000),capture,opened:false,ready:resolve,fail:reject,settled:false}
      this.jobs.set(id,job)
      child.stdout.setEncoding('utf8');child.stderr.resume();child.stdin.on('error',()=>{})
      child.stdout.on('data',(chunk:string)=>{
        if(this.jobs.get(id)!==job)return
        job.buffer+=chunk
        if(job.buffer.length>128*1024){this.finish(id,job,'Réponse de connexion inattendue. Réessaie.');return}
        let end:number
        while((end=job.buffer.indexOf('\n'))>=0) {
          const line=job.buffer.slice(0,end);job.buffer=job.buffer.slice(end+1)
          const url=subscriptionLoginUrl(line) ?? subscriptionLoginUrl(stripVTControlCharacters(line))
          if(!job.opened && url) {
            if(!isManualFallbackLoginUrl(url))openOnce(url)
            else if(!job.fallbackTimer) {
              // Give $BROWSER plenty of headroom to deliver the automatic localhost-callback URL first.
              job.fallbackTimer=setTimeout(()=>{if(job)job.fallbackTimer=undefined;openOnce(url)},this.deps.fallbackDelayMs ?? 2500)
            }
          }
        }
      })
      child.once('error',()=>this.finish(id,job!,'Le client Claude n’a pas pu démarrer.'))
      child.once('close',code=>this.finish(id,job!,code===0?undefined:'La connexion Claude n’a pas abouti. Réessaie.'))
    })
  }
  submitCode(id:string,value:string):void {
    const job=this.jobs.get(id),code=value.trim()
    if(!job || job.settled || !job.child.stdin.writable)throw Error('Aucune connexion n’attend de code.')
    if(code.length>4096 || !/^[A-Za-z0-9_+./%~=-]+#[A-Za-z0-9_+./%~=-]+$/.test(code))throw Error('Colle le code de connexion complet fourni par Claude.')
    job.child.stdin.write(code+'\n')
  }
  private finish(id:string,job:LoginJob,error?:string):void {
    if(this.jobs.get(id)!==job || job.settled)return
    job.settled=true;clearTimeout(job.timer)
    if(job.fallbackTimer){clearTimeout(job.fallbackTimer);job.fallbackTimer=undefined}
    job.capture?.close();job.capture=null
    this.jobs.delete(id);job.buffer=''
    job.child.stdin.end();job.child.kill('SIGTERM')
    if(error)job.fail(Error(error));else job.ready()
    this.deps.finished(id,error)
  }
  cancel(id:string):void {
    const job=this.jobs.get(id);if(!job)return
    this.jobs.delete(id);clearTimeout(job.timer)
    if(job.fallbackTimer){clearTimeout(job.fallbackTimer);job.fallbackTimer=undefined}
    job.capture?.close();job.capture=null
    job.buffer='';job.settled=true;job.fail(Error('Connexion annulée.'));job.child.stdin.end();job.child.kill('SIGTERM')
  }
  dispose():void {for(const id of [...this.jobs.keys()])this.cancel(id)}
}
