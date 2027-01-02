// What Jarvis can do in Apex beyond its five first actions. Reading and moving around answer at once. An order is planned here,
// shown word for word, and carried out by `JarvisAccess` only after the key press. Everything goes through the functions the
// interface itself uses, so Apex's own rules stay in force.
import {randomUUID} from 'node:crypto'
import {accountMode,accountModel,capPermissionMode,defaultAccountMode,modelEffort} from '../shared/accountModels'
import {conversationActivity} from '../shared/activity'
import {conversationFolder,conversationFolders,isConversationFolder,type ConversationFolderId} from '../shared/categories'
import {canGroupConversation} from '../shared/coordination'
import type {ConversationSearchPage} from '../shared/conversationSearch'
import {effortChoices,modelChoices} from '../shared/jarvis/plan'
import {JARVIS_WORK,type JarvisList,type JarvisMoreRequest,type JarvisOrder,type JarvisPlace} from '../shared/jarvisOrders'
import {JarvisRefusal,jarvisMessage,type JarvisErrorCode} from '../shared/jarvisAccess'
import type {RoutinesView} from '../shared/localRoutines'
import {orchestrationText} from '../shared/orchestration'
import type {ApexProject} from '../shared/projects'
import {modelQuota,quotaWindows,supportsAutoRouting} from '../shared/quota'
import {automaticTitle} from '../shared/titles'
import {isApiAccount,PERMISSION_MODES,providerOf,type Account,type BrowserAction,type BrowserState,type NewSessionInput,type Prefs,type SessionPatch,type SessionSummary} from '../shared/types'
import {QuotaHeldError} from './limitManager'

export interface JarvisOrderDeps {
  /** Looks inside the messages, on this Mac only: no model, no request. */
  searchInside:(query:string,options:{archived:boolean;cursor?:string})=>Promise<ConversationSearchPage>
  open:(place:JarvisPlace,id?:string)=>void
  /** Apex's own browser, in the conversation on screen. */
  browserState:()=>BrowserState
  browse:(action:BrowserAction)=>Promise<unknown>
  accounts:()=>readonly Account[]
  defaultAccount:()=>Account|undefined
  refreshQuotas:()=>Promise<unknown>
  prefs:()=>Prefs
  projects:()=>readonly ApexProject[]
  routines:()=>RoutinesView
  /** The folder a new conversation starts in, unless its project has one. */
  folder:()=>string|null
  start:(input:NewSessionInput,text:string)=>Promise<unknown>
  stop:(id:string)=>Promise<unknown>
  interrupted:(id:string)=>boolean
  resume:(ids:string[])=>Promise<{started:number;failed:number;uncertain:number;awaiting?:number}>
  update:(id:string,patch:SessionPatch)=>Promise<unknown>
  unread:(id:string,unread:boolean)=>void
  place:(id:string,folder:ConversationFolderId)=>void
  group:(id:string,into:string|null)=>void
  runRoutine:(id:string)=>void
}
/** What `JarvisAccess` already decides: which conversation may be touched, and which one may receive words. */
export interface JarvisOrderCore {
  summaries:()=>readonly SessionSummary[]
  hidden:(id:string)=>boolean
  title:(summary:SessionSummary)=>string
  unlocked:(id:string)=>SessionSummary
  recipient:(id:string,leaving?:boolean)=>SessionSummary
  hasPending:(id:string)=>boolean
  send:(id:string,text:string,valid:()=>boolean)=>Promise<void>
}

export type JarvisResult='done' | 'refused' | 'unconfirmed'
/** Exactly what the user sees before their key press. Planned again when it comes: one difference, and nothing is done. */
export interface JarvisShown {order:JarvisOrder['do'];targets:{id:string;title:string}[];lines:string[];text?:string}
export interface JarvisPlan {shown:JarvisShown;run:(valid:()=>boolean)=>Promise<{id?:string;state:JarvisResult}[]>}

const SEARCH_MS=8000,MAX_HITS=8
const refusal=(code:JarvisErrorCode,message:string)=>new JarvisRefusal(code,message)
const one=(value:string,max=200)=>orchestrationText(value.replace(/[\r\n]+/g,' '),max).trim()

export class JarvisOrders {
  constructor(private deps:JarvisOrderDeps,private core:JarvisOrderCore) {}

  // ---- at once: reading and moving around ----

  /** Looks inside the messages, newest conversations first, until the time is up. `complete` false: some were not read. */
  async search(query:string,archived:boolean) {
    const until=Date.now()+SEARCH_MS,found=new Map<string,string>()
    let page=await this.deps.searchInside(query,{archived}),limited=page.limited
    for(;;) {
      for(const hit of page.hits)if(!found.has(hit.sessionId))found.set(hit.sessionId,hit.snippet)
      if(!page.cursor || Date.now()>until)break
      page=await this.deps.searchInside(query,{archived,cursor:page.cursor})
      limited||=page.limited
    }
    const rows=this.core.summaries().filter(item=>found.has(item.id) && !this.core.hidden(item.id)).sort((a,b)=>b.lastActivityAt-a.lastActivityAt)
    return {total:rows.length,complete:!page.cursor && !limited,
      conversations:rows.slice(0,MAX_HITS).map(item=>({id:item.id,title:this.core.title(item),state:conversationActivity(item).kind,archived:item.archived,lastActivityAt:item.lastActivityAt,excerpt:one(found.get(item.id)!,240)}))}
  }

  open(place:JarvisPlace,id?:string) {
    const name=place==='project'?this.project(id!).name:place==='folder'?this.folder(id!).name:undefined
    this.deps.open(place,id)
    return {place,...(name?{name:one(name)}:{})}
  }

  async overview(of:JarvisList,fresh:boolean):Promise<object> {
    if(of==='accounts' && fresh)await this.deps.refreshQuotas()
    const now=Date.now(),prefs=this.deps.prefs()
    switch(of) {
      // Never an email, an organisation or a key: the name the user gave, and numbers.
      case 'accounts':return {items:this.deps.accounts().map(account=>{
        const windows=quotaWindows(account,now),model=accountModel(account,prefs.defaultModel)
        return {id:account.id,name:one(account.label,80),provider:providerOf(account),signedIn:account.loggedIn,billed:isApiAccount(account),isDefault:account.id===this.deps.defaultAccount()?.id,
          ...modelQuota(account,model,now,windows),seenAt:account.usage?.updatedAt ?? null,
          windows:windows.map(({label,model,usedPercent,remainingPercent,resetsAt,resetPassed})=>({label:one(label,60),model,usedPercent,remainingPercent,resetsAt,resetPassed})),
          models:isApiAccount(account)?[]:modelChoices(account,prefs.defaultModel).slice(0,30).map(choice=>({id:choice.value,name:one(choice.label,80),efforts:effortChoices(account,choice.value)}))}
      })}
      case 'projects':return {items:this.deps.projects().slice(0,200).map(project=>({id:project.id,name:one(project.name)}))}
      case 'folders': {
        const counts=new Map<string,number>()
        for(const item of this.core.summaries())if(!item.archived && !this.core.hidden(item.id)){const id=conversationFolder(item,prefs.customFolders);counts.set(id,(counts.get(id) ?? 0)+1)}
        return {items:conversationFolders(prefs.customFolders).map(folder=>({id:folder.id,name:one(folder.name),count:counts.get(folder.id) ?? 0}))}
      }
      case 'routines': {
        const view=this.deps.routines()
        return {items:view.routines.slice(0,100).map(routine=>({id:routine.id,name:one(routine.name),enabled:routine.enabled,health:routine.health,next:routine.next ?? null,note:routine.note?one(routine.note,240):null})),...(view.problem?{problem:one(view.problem,240)}:{})}
      }
      case 'working': {
        const rows=this.core.summaries().filter(item=>!item.archived && !this.core.hidden(item.id) && conversationActivity(item).running).sort((a,b)=>b.lastActivityAt-a.lastActivityAt)
        return {total:rows.length,items:rows.slice(0,30).map(item=>({id:item.id,title:this.core.title(item),state:conversationActivity(item).kind}))}
      }
    }
  }

  /** Moves around in Apex's own browser. The page itself is never read, clicked or typed in. */
  async browser(request:JarvisMoreRequest & {action:'browser'}) {
    const {step}=request
    if(step!=='tabs') {
      this.deps.open('browser')
      const tabs=this.deps.browserState().tabs
      if(!tabs.length && step!=='go' && step!=='new_tab')throw refusal('not_found','Aucun onglet n’est ouvert dans le navigateur d’Apex.')
      const tab=step==='tab'?tabs[request.tab!-1]:undefined
      if(step==='tab' && !tab)throw refusal('not_found','Cet onglet n’existe pas.')
      const action:BrowserAction=step==='go'?{kind:'new',url:request.url!}:step==='new_tab'?{kind:'new'}
        :step==='tab'?{kind:'activate',tabId:tab!.id}:step==='find'?{kind:'find',query:request.query!}:step==='stop_find'?{kind:'stopFind'}
        :step==='zoom_in'?{kind:'zoom',direction:1}:step==='zoom_out'?{kind:'zoom',direction:-1}:step==='zoom_reset'?{kind:'zoom',direction:0}:{kind:step}
      await this.deps.browse(action)
    }
    const state=this.deps.browserState()
    return {tabs:state.tabs.slice(0,40).map((tab,index)=>({number:index+1,title:one(tab.title,120),active:tab.id===state.activeTabId}))}
  }

  // ---- after a key press ----

  private project(id:string):ApexProject {
    const project=this.deps.projects().find(item=>item.id===id)
    if(!project)throw refusal('not_found','Ce projet n’existe plus.')
    return project
  }
  private folder(id:string):{id:ConversationFolderId;name:string} {
    const folder=conversationFolders(this.deps.prefs().customFolders).find(item=>item.id===id)
    if(!folder || !isConversationFolder(folder.id,this.deps.prefs().customFolders))throw refusal('not_found','Ce dossier n’existe plus.')
    return folder
  }
  private choice(account:Account,model:string|undefined,effort:string|undefined,current?:SessionSummary) {
    const prefs=this.deps.prefs(),value=model ?? current?.model ?? accountModel(account,prefs.defaultModel)
    const found=modelChoices(account,prefs.defaultModel,current?.model).find(item=>item.value===value)
    if(!found)throw refusal('unavailable','Ce modèle n’est pas proposé par ce compte.')
    const efforts=effortChoices(account,value),level=effort ?? (current?.effort && efforts.includes(current.effort)?current.effort:modelEffort(account,value,prefs.defaultEffort))
    if(effort!==undefined && !(efforts as string[]).includes(effort))throw refusal('unavailable','Ce modèle ne propose pas cet effort.')
    return {model:value,effort:level as NewSessionInput['effort'],name:one(found.label,80)}
  }

  /** Checks an order and says what would happen. Throws a refusal; changes nothing. */
  plan(order:JarvisOrder):JarvisPlan {
    if(order.do==='start')return this.planStart(order)
    if(order.do==='routine')return this.planRoutine(order)
    const targets=order.ids.map(id=>order.do==='tell' || order.do==='resume'?this.core.recipient(id):this.core.unlocked(id))
    const lines:string[]=[]
    const each=(act:(id:string)=>unknown)=>async(valid:()=>boolean)=>{
      const results:{id:string;state:JarvisResult}[]=[]
      for(const {id} of targets) {
        if(!valid()){results.push({id,state:'refused'});continue}
        try {await act(id);results.push({id,state:'done'})} catch {results.push({id,state:'unconfirmed'})}
      }
      return results
    }
    const quiet=(target:SessionSummary)=>{if(target.status==='waiting' || this.core.hasPending(target.id))throw refusal('needs_decision',`« ${this.core.title(target)} » attend ta décision dans Apex.`)}
    const shown=(text?:string):JarvisShown=>({order:order.do,targets:targets.map(item=>({id:item.id,title:this.core.title(item)})),lines,...(text!==undefined?{text}:{})})
    switch(order.do) {
      case 'tell': {
        const text=orchestrationText(order.text!,order.text!.length).trim()
        return {shown:shown(text),run:async valid=>{
          const results:{id:string;state:JarvisResult}[]=[]
          for(const {id} of targets) {
            const still=()=>{try {return valid() && !!this.core.recipient(id,true)} catch {return false}}
            // Refused before it left: nothing reached this one, and the others are told.
            if(!still()){results.push({id,state:'refused'});continue}
            try {await this.core.send(id,jarvisMessage(text),still);results.push({id,state:'done'})}
            catch(error) {results.push({id,state:error instanceof QuotaHeldError?'refused':'unconfirmed'})}
          }
          return results
        }}
      }
      case 'stop':
        for(const target of targets) {
          // Stopping would also answer a question that waits: that decision is the user's, in Apex.
          quiet(target)
          if(!['starting','running'].includes(target.status))throw refusal('unavailable',`« ${this.core.title(target)} » ne travaille pas.`)
        }
        return {shown:shown(),run:each(id=>this.deps.stop(id))}
      case 'resume':
        for(const target of targets)if(!this.deps.interrupted(target.id))throw refusal('unavailable',`« ${this.core.title(target)} » n’a pas été interrompue : dis-lui plutôt de continuer.`)
        return {shown:shown(),run:async valid=>{
          if(!valid())return targets.map(({id})=>({id,state:'refused' as const}))
          const done=await this.deps.resume(targets.map(item=>item.id)).catch(()=>undefined)
          const sure=!!done && !done.failed && !done.uncertain
          return targets.map(({id})=>({id,state:sure?'done' as const:'unconfirmed' as const}))
        }}
      case 'archive':
        for(const target of targets) {
          quiet(target)
          if(conversationActivity(target).running)throw refusal('unavailable',`« ${this.core.title(target)} » travaille encore.`)
        }
        return {shown:shown(),run:each(id=>this.deps.update(id,{archived:true}))}
      case 'unarchive':return {shown:shown(),run:each(id=>this.deps.update(id,{archived:false}))}
      case 'pin':
        if(targets.some(item=>item.coordinatorId))throw refusal('unavailable','Une conversation d’un groupe ne s’épingle pas : sors-la d’abord du groupe.')
        return {shown:shown(),run:each(id=>this.deps.update(id,{pinned:true}))}
      case 'unpin':return {shown:shown(),run:each(id=>this.deps.update(id,{pinned:false}))}
      case 'read':case 'unread':return {shown:shown(),run:each(id=>this.deps.unread(id,order.do==='unread'))}
      case 'rename': {
        const title=one(order.title!,80)
        if(!title)throw refusal('bad_request','Donne un titre.')
        lines.push(`Nouveau titre : ${title}`)
        return {shown:shown(),run:each(id=>this.deps.update(id,{title}))}
      }
      case 'folder': {
        const folder=this.folder(order.folder!)
        lines.push(`Dossier : ${one(folder.name)}`)
        if(targets.some(item=>item.coordinatorId))lines.push('Sort de son groupe.')
        if(targets.some(item=>item.pinned))lines.push('N’est plus épinglée.')
        return {shown:shown(),run:each(id=>this.deps.place(id,folder.id))}
      }
      case 'group': {
        const into=this.core.unlocked(order.into!),parents=new Map(this.core.summaries().flatMap(item=>item.coordinatorId?[[item.id,item.coordinatorId] as const]:[]))
        for(const target of targets)if(!canGroupConversation(target,into,parents))throw refusal('unavailable',`« ${this.core.title(target)} » ne peut pas aller sous « ${this.core.title(into)} ».`)
        lines.push(`Sous la conversation : ${this.core.title(into)}`)
        if(targets.some(item=>item.pinned))lines.push('N’est plus épinglée.')
        return {shown:shown(),run:each(id=>this.deps.group(id,into.id))}
      }
      case 'ungroup':
        for(const target of targets)if(!target.coordinatorId)throw refusal('unavailable',`« ${this.core.title(target)} » n’est dans aucun groupe.`)
        return {shown:shown(),run:each(id=>this.deps.group(id,null))}
      case 'tune': {
        const patches=new Map<string,SessionPatch>(),names=new Set<string>()
        for(const target of targets) {
          const account=this.deps.accounts().find(item=>item.id===target.accountId)
          if(!account?.loggedIn)throw refusal('signed_out','Le compte de cette conversation est déconnecté.')
          if(isApiAccount(account))throw refusal('billed','Cette conversation est facturée à l’usage : change-la dans Apex.')
          const {model,effort,name}=this.choice(account,order.model,order.effort,target)
          patches.set(target.id,{...(order.model!==undefined?{model}:{}),effort})
          names.add(`Modèle : ${name}, effort ${effort}`)
        }
        lines.push(...names)
        return {shown:shown(),run:each(id=>this.deps.update(id,patches.get(id)!))}
      }
    }
  }

  /** A new conversation with the user's words. Its own approvals stay: a voice never starts one that asks for nothing. */
  private planStart(order:JarvisOrder):JarvisPlan {
    const account=order.account!==undefined?this.deps.accounts().find(item=>item.id===order.account):this.deps.defaultAccount(),prefs=this.deps.prefs()
    if(!account)throw refusal('not_found','Ce compte n’existe pas dans Apex.')
    if(!account.loggedIn)throw refusal('signed_out','Ce compte est déconnecté.')
    if(isApiAccount(account))throw refusal('billed','Ce compte est facturé à l’usage : lance la conversation dans Apex.')
    const {model,effort,name}=this.choice(account,order.model,order.effort)
    if(modelQuota(account,model).status==='blocked')throw refusal('limited','Ce compte n’a plus de quota pour ce modèle.')
    const project=order.project!==undefined?this.project(order.project):undefined,folder=order.folder!==undefined?this.folder(order.folder):undefined
    const cwd=project?.cwd ?? this.deps.folder()
    if(!cwd)throw refusal('unavailable','Aucun dossier de travail : lance la conversation dans Apex.')
    const mode=accountMode(account,capPermissionMode('auto',defaultAccountMode(account,prefs)))
    const text=orchestrationText(order.text!,order.text!.length).trim(),words=one(text,1000).replace(/\u2014/g,'-')
    let autoTitle:string|undefined
    try {autoTitle=automaticTitle(words.length>60?words.slice(0,60).replace(/\s+\S*$/,'')+'…':words)} catch {/* Apex names it itself */}
    const input:NewSessionInput={id:randomUUID(),byUser:true,...(autoTitle?{autoTitle}:{}),...(project?{projectId:project.id}:{}),...(folder?{categoryOverride:folder.id}:{}),
      cwd,accountId:account.id,accountRouting:'manual',model,effort,permissionMode:mode,fastMode:false}
    const lines=[`Compte : ${one(account.label,80)}`,`Modèle : ${name}, effort ${effort}`,...(project?[`Projet : ${one(project.name)}`]:[]),...(folder?[`Dossier : ${one(folder.name)}`]:[]),
      `Travaille dans : ${one(cwd,300)}`,`Autorisations : ${PERMISSION_MODES.find(item=>item.value===mode)!.label}`]
    return {shown:{order:'start',targets:[],lines,text},run:async valid=>{
      if(!valid())return [{state:'refused'}]
      try {await this.deps.start(input,jarvisMessage(text))} catch(error) {return [{state:error instanceof QuotaHeldError?'refused':'unconfirmed'}]}
      // The account shown is the one it started on. From here on it may change by itself, like any other conversation.
      if(order.account===undefined && supportsAutoRouting(providerOf(account)))await this.deps.update(input.id!,{accountRouting:'auto'}).catch(()=>undefined)
      return [{id:input.id!,state:'done'}]
    }}
  }

  private planRoutine(order:JarvisOrder):JarvisPlan {
    const routine=this.deps.routines().routines.find(item=>item.id===order.routine)
    if(!routine)throw refusal('not_found','Cette routine n’existe plus.')
    const target=this.core.recipient(routine.targetId)
    if(routine.health==='running')throw refusal('unavailable','Cette routine tourne déjà.')
    return {shown:{order:'routine',targets:[{id:target.id,title:this.core.title(target)}],lines:[`Routine : ${one(routine.name)}`]},run:async valid=>{
      if(!valid())return [{id:target.id,state:'refused'}]
      // It refuses before it sends anything, with its own reason.
      try {this.deps.runRoutine(routine.id)} catch(error) {throw refusal('unavailable',one(error instanceof Error?error.message:'Cette routine ne peut pas partir.',240))}
      return [{id:target.id,state:'done'}]
    }}
  }
}
/** How many messages an order sends, for the hourly limit. */
export const jarvisWork=(order:JarvisOrder)=>JARVIS_WORK.includes(order.do)?Math.max(1,order.ids.length):0
