import {existsSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {cloudLogObservation,cloudSessionIds,cloudSessionUrl,type CloudTask,type CloudTaskSnapshot,type CloudConversationOverview} from '../shared/cloudTasks'
import {providerOf,type Account} from '../shared/types'
import type {Accounts} from './accounts'
import {childEnv,claudeBin,claudeHome} from './env'
import {NativeMcp} from './nativeMcp'
import {referenceFileTexts} from './referenceTexts'

interface Tracked {conversationId:string;identity:string;task:CloudTask}
interface Deps {
  accounts:Accounts
  dir:string
  source:(id:string)=>{accountId:string|null;paths:string[];texts:string[]}|undefined
  read?:(account:Account,id:string)=>Promise<unknown>
  changed?:(conversationId:string,snapshot:CloudTaskSnapshot)=>void
}
const identity=(account:Account)=>JSON.stringify([account.id,account.email,account.orgId,account.configDir])

/** Read-only observations, bound to the original account. Never starts, resumes or cancels a cloud run. */
export class CloudTasks {
  private tracked:Tracked[]=[]
  private pending=new Map<string,Promise<CloudTaskSnapshot>>()
  private clients=new Set<NativeMcp>()
  private file:string
  constructor(private deps:Deps) {
    this.file=join(deps.dir,'cloud-tasks.json')
    if(existsSync(this.file)) {
      try {const rows=JSON.parse(readFileSync(this.file,'utf8'));if(Array.isArray(rows))this.tracked=rows.filter(row=>typeof row.conversationId==='string' && typeof row.identity==='string' && cloudSessionIds(row.task?.id ?? '').includes(row.task?.id) && typeof row.task?.accountId==='string').slice(-1000)} catch { /* Discovery remains available if the optional cache is unreadable. */ }
    }
  }
  dispose():void {for(const client of this.clients)client.close()}
  private save():void {
    this.tracked=this.tracked.slice(-1000)
    writeFileSync(this.file+'.tmp',JSON.stringify(this.tracked),{mode:0o600});renameSync(this.file+'.tmp',this.file)
  }
  observe(conversationId:string,accountId:string|null,texts:string[]):void {
    const account=this.deps.accounts.get(accountId)
    if(!account || providerOf(account)!=='claude' || !account.orgId) return
    let changed=false
    for(const id of cloudSessionIds(texts.join('\n'))) if(!this.tracked.some(row=>row.conversationId===conversationId && row.task.id===id)) {
      this.tracked.push({conversationId,identity:identity(account),task:{id,accountId:account.id,url:cloudSessionUrl(id),state:'unknown'}});changed=true
    }
    if(changed) {
      try {this.save()} catch { /* Optional discovery must not interrupt a model response. */ }
      this.deps.changed?.(conversationId,this.view(conversationId))
    }
  }
  async list(conversationId:string):Promise<CloudTaskSnapshot> {
    const source=this.deps.source(conversationId)
    if(!source) throw new Error('Conversation introuvable.')
    const texts=await Promise.all([...new Set(source.paths)].slice(-6).map(referenceFileTexts))
    this.observe(conversationId,source.accountId,[...source.texts,...texts.flat()])
    return this.view(conversationId)
  }
  private view(id:string):CloudTaskSnapshot {
    const tasks=this.tracked.filter(row=>row.conversationId===id).map(row=>({...row.task,url:cloudSessionUrl(row.task.id)}))
    return {tasks,checkedAt:tasks.length && tasks.every(task=>task.checkedAt)?Math.min(...tasks.map(task=>task.checkedAt!)):undefined}
  }
  overview():CloudConversationOverview[] {
    return [...new Set(this.tracked.map(row=>row.conversationId))].flatMap(conversationId=>{
      const source=this.deps.source(conversationId)
      if(!source)return []
      const tasks=this.view(conversationId).tasks
      const reports=tasks.filter(task=>task.state==='reported' && !task.error).length
      const reads=tasks.flatMap(task=>task.checkedAt?[task.checkedAt]:[])
      return [{conversationId,title:source.texts[0] || conversationId,sessions:tasks.length,reports,unconfirmed:tasks.length-reports,checkedAt:reads.length===tasks.length?Math.min(...reads):undefined}]
    })
  }
  refresh(id:string):Promise<CloudTaskSnapshot> {
    const existing=this.pending.get(id)
    if(existing)return existing
    const request=this.refreshOnce(id).finally(()=>this.pending.delete(id))
    this.pending.set(id,request);return request
  }
  private async refreshOnce(id:string):Promise<CloudTaskSnapshot> {
    await this.list(id)
    const rows=this.tracked.filter(row=>row.conversationId===id && (!row.task.checkedAt || Date.now()-row.task.checkedAt>=30000))
    if(!rows.length)return this.view(id)
    for(const accountId of new Set(rows.map(row=>row.task.accountId))) {
      const group=rows.filter(row=>row.task.accountId===accountId)
      let client:NativeMcp|undefined
      try {
        const account=this.deps.accounts.get(accountId)
        if(!account?.loggedIn || providerOf(account)!=='claude' || group.some(row=>row.identity!==identity(account)))throw new Error('Reconnecte le compte d’origine pour lire ces sessions.')
        const auth=await this.deps.accounts.authStatus(account.configDir)
        if(!auth?.loggedIn || auth.email!==account.email || auth.orgId!==account.orgId)throw new Error('L’identité du compte cloud a changé.')
        if(!this.deps.read) {
          const bin=await claudeBin();if(!bin)throw new Error('CLI Claude introuvable.')
          client=new NativeMcp();this.clients.add(client)
          const env=await childEnv(account.configDir)
          for(const key of Object.keys(env))if(/^(OPENAI_|CODEX_)/.test(key))delete env[key]
          await client.start(bin,claudeHome(),env,{disableHooks:true})
        }
        const read=async(row:Tracked)=>{
          try {
            const reply=this.deps.read?await this.deps.read(account,row.task.id):await client!.request('tools/call',{name:'RemoteTrigger',arguments:{action:'get_run_log',session_id:row.task.id}},30000)
            const current=this.deps.accounts.get(accountId)
            if(!current?.loggedIn || identity(current)!==row.identity)throw new Error('Le compte a changé pendant la lecture.')
            const observation=cloudLogObservation(reply,row.task.id,Date.now())
            row.task={...row.task,...observation,report:observation.report ?? row.task.report,error:undefined}
          }catch {row.task={...row.task,error:'Lecture non confirmée. Le dernier état conservé peut être périmé.',checkedAt:Date.now()}}
        }
        let next=0
        await Promise.all([0,1].map(async()=>{while(next<group.length)await read(group[next++])}))
      }catch(error) {for(const row of group)row.task={...row.task,error:(error as Error).message,checkedAt:Date.now()}}
      finally {if(client){this.clients.delete(client);client.close()}}
    }
    this.save();return this.view(id)
  }
}
