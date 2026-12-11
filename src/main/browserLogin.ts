import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process'
import {stripVTControlCharacters} from 'node:util'

export function subscriptionLoginUrl(text:string):string|undefined {
  for(const value of text.match(/https:\/\/[^\s\u0000-\u0020\u007f<>]+/g) ?? []) {
    try {const url=new URL(value)
      if(url.protocol==='https:' && !url.port && !url.username && !url.password && ((url.hostname==='claude.com' && url.pathname==='/cai/oauth/authorize') || (url.hostname==='claude.ai' && url.pathname==='/oauth/authorize')) && url.searchParams.get('state') && url.searchParams.get('code_challenge'))return url.href
    }catch { /* Ignore decoration or non-authorization links. */ }
  }
  return undefined
}
interface LoginJob {child:ChildProcessWithoutNullStreams;buffer:string;timer:NodeJS.Timeout;opened:boolean;ready:()=>void;fail:(error:Error)=>void;settled:boolean}
interface Deps {open:(url:string)=>Promise<void>;finished:(id:string,error?:string)=>void;spawn?:typeof spawn}
/** The official client owns OAuth/callbacks/credentials. Apex only opens its validated authorization URL. */
export class BrowserLogin {
  private jobs=new Map<string,LoginJob>()
  constructor(private deps:Deps){}
  start(id:string,bin:string,cwd:string,env:NodeJS.ProcessEnv,email?:string):Promise<void> {
    if(this.jobs.has(id))return Promise.resolve()
    return new Promise<void>((resolve,reject)=>{
      // The native client prints its URL; its opener is a no-op so Apex opens the browser exactly once.
      const child=(this.deps.spawn ?? spawn)(bin,['--settings','{"disableAllHooks":true}','auth','login','--claudeai',...(email?['--email',email]:[])],{cwd,env:{...env,BROWSER:'/usr/bin/true',DISABLE_AUTOUPDATER:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'},stdio:['pipe','pipe','pipe']}) as ChildProcessWithoutNullStreams
      const job:LoginJob={child,buffer:'',timer:setTimeout(()=>this.finish(id,job,'La connexion a expiré. Réessaie.'),15*60*1000),opened:false,ready:resolve,fail:reject,settled:false}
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
          if(!job.opened && url){job.opened=true;void this.deps.open(url).then(()=>{if(this.jobs.get(id)===job)job.ready()}).catch(()=>this.finish(id,job,'Impossible d’ouvrir la connexion Claude dans le navigateur.'))}
        }
      })
      child.once('error',()=>this.finish(id,job,'Le client Claude n’a pas pu démarrer.'))
      child.once('close',code=>this.finish(id,job,code===0?undefined:'La connexion Claude n’a pas abouti. Réessaie.'))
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
    job.settled=true;clearTimeout(job.timer);this.jobs.delete(id);job.buffer=''
    job.child.stdin.end();job.child.kill('SIGTERM')
    if(error)job.fail(Error(error));else job.ready()
    this.deps.finished(id,error)
  }
  cancel(id:string):void {const job=this.jobs.get(id);if(!job)return;this.jobs.delete(id);clearTimeout(job.timer);job.buffer='';job.settled=true;job.fail(Error('Connexion annulée.'));job.child.stdin.end();job.child.kill('SIGTERM')}
  dispose():void {for(const id of this.jobs.keys())this.cancel(id)}
}
