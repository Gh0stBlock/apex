import {emptyLoadView,LOAD_MAX_CONVERSATIONS,loadMargin,type LoadSettings,type LoadView} from '../shared/loadManager'
import {projectAllowed,type LoadProject} from './loadManager/project'

export type LoadEngineKind='claude'|'codex'|'antigravity'|'grok'
export interface LoadEngine {env:Record<string,string>;pathPrefix:string;args:string[]}
/** The part of LoadManager this file needs. */
interface Manager {
  start():Promise<void>;stop():Promise<void>;view():LoadView;settingsChanged():void
  engine(kind:LoadEngineKind,conversationId?:string):LoadEngine
  folder(job:string):Promise<string|null>
}
interface Deps {
  cores:number
  enabled:()=>boolean
  settings:()=>LoadSettings|undefined
  save:(settings:LoadSettings)=>void
  create:()=>Manager
  changed:(view:LoadView)=>void
  project:(cwd:string)=>Promise<LoadProject|null>
  /** Native dialog: only the user lets a project leave this Mac. */
  confirmProject:(project:LoadProject)=>Promise<boolean>
}
const MIN_CONVERSATIONS=4
const nothing=():LoadEngine=>({env:{},pathPrefix:'',args:[]})
const whole=(value:unknown,min:number,max:number,message:string):number=>{
  if(typeof value!=='number' || !Number.isInteger(value) || value<min || value>max)throw Error(message)
  return value
}

/** Turns the module on and off and guards its settings. The queue itself lives in its own process. */
export class LoadManagerHost {
  private manager:Manager|null=null
  private turn:Promise<void>=Promise.resolve()
  constructor(private deps:Deps) {}
  /** True only while the module runs: account routing and the number of conversations then follow the load. */
  get on():boolean {return !!this.manager}
  settings():LoadSettings {return this.deps.settings() ?? {}}
  view():LoadView {return this.manager?.view() ?? emptyLoadView(this.deps.cores,this.settings())}
  /** Follows the module switch. Calls run one after the other, so a quick off and on never leaves two queues. */
  sync():Promise<void> {
    return this.turn=this.turn.then(async()=>{
      const wanted=this.deps.enabled()
      if(wanted===!!this.manager)return
      if(wanted) {
        const manager=this.manager=this.deps.create()
        try{await manager.start()}
        catch(error){console.error('Load Manager start',error)} // Its view says `stopped`; commands still run.
      } else {
        const manager=this.manager!
        this.manager=null
        try{await manager.stop()}catch(error){console.error('Load Manager stop',error)}
      }
      this.deps.changed(this.view())
    })
  }
  async dispose():Promise<void> {await this.turn;const manager=this.manager;this.manager=null;await manager?.stop().catch(()=>undefined)}
  /** The switch under way is over: an engine started before that would keep a PATH without the queue. */
  ready():Promise<void> {return this.turn}
  engine(kind:LoadEngineKind,conversationId?:string):LoadEngine {
    // An engine must always start: without the queue its commands simply run as before.
    try{return this.manager?.engine(kind,conversationId) ?? nothing()}
    catch(error){console.error('Load Manager engine',error);return nothing()}
  }
  /** Undefined while the module is off: the number of conversations then follows its fixed limit. */
  room():{max:number;busy:number|null;cores:number;margin:number}|undefined {
    if(!this.manager)return undefined
    const {mac}=this.manager.view(),settings=this.settings()
    return {max:settings.maxConversations ?? LOAD_MAX_CONVERSATIONS,busy:mac.busy,cores:this.deps.cores,margin:loadMargin(this.deps.cores,settings)}
  }
  /** Null puts a setting back to its default. The connector and new projects need their native dialog. */
  patch(input:unknown):LoadSettings {
    if(!input || typeof input!=='object' || Array.isArray(input))throw Error('Réglage du Load Manager invalide.')
    const raw=input as Record<string,unknown>,next:LoadSettings={...this.settings()}
    const number=(key:'margin'|'maxConversations',min:number,max:number,message:string)=>{
      if(!(key in raw))return
      if(raw[key]===null || raw[key]===undefined)delete next[key]
      else next[key]=whole(raw[key],min,max,message)
    }
    number('margin',0,this.deps.cores-1,'Nombre de cœurs gardés libres invalide.')
    number('maxConversations',MIN_CONVERSATIONS,LOAD_MAX_CONVERSATIONS,'Nombre de conversations invalide.')
    if('connector' in raw && raw.connector==null)delete next.connector
    else if(raw.connector!==undefined && raw.connector!==next.connector)throw Error('Choisis ce programme avec le bouton prévu.')
    if(raw.allowedProjects!==undefined) {
      const kept=raw.allowedProjects,current=next.allowedProjects ?? []
      if(!Array.isArray(kept))throw Error('Projets autorisés invalides.')
      // Removing is free, adding is not: anything unknown is refused as a whole.
      const known=kept.map(item=>current.find(old=>old.folder===item?.folder && old.origin===(item?.origin ?? null)))
      if(known.some(item=>!item))throw Error('Autorise ce projet depuis sa conversation.')
      next.allowedProjects=current.filter(item=>known.includes(item))
    }
    return this.store(next)
  }
  chooseConnector(path:string):LoadSettings {return this.store({...this.settings(),connector:path})}
  /** The project of that command: its conversation may have been opened in another one. */
  async allowProject(job:string):Promise<boolean> {
    const cwd=await this.manager?.folder(job)
    if(!cwd)throw Error('Cette commande n’est plus dans la file. Autorise le projet à sa prochaine commande.')
    const project=await this.deps.project(cwd)
    if(!project)throw Error('Ce dossier n’est pas un dépôt git : il reste sur ce Mac.')
    if(projectAllowed(project,this.settings()))return true
    if(!await this.deps.confirmProject(project))return false
    const {folder,origin}=project,settings=this.settings()
    // The answer replaces an older one given for another origin of the same folder.
    this.store({...settings,allowedProjects:[...(settings.allowedProjects ?? []).filter(item=>item.folder!==folder),{folder,origin}]})
    return true
  }
  private store(next:LoadSettings):LoadSettings {
    this.deps.save(next)
    this.manager?.settingsChanged()
    this.deps.changed(this.view())
    return next
  }
}
