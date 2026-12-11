import {randomUUID} from 'node:crypto'
import {existsSync,statSync} from 'node:fs'
import {isAbsolute} from 'node:path'
import type {Store} from './store'
import {buildProjectContext,conversationMemory,projectInput,type ApexProject,type ProjectContextView,type ProjectInput} from '../shared/projects'
import {applyPatches,buildIndex} from '../shared/transcript'
import type {Item,RelaisEvent,SessionSummary} from '../shared/types'

/** Explicit membership is the context boundary. Projects do not merge native conversations or accounts. */
export class Projects {
  private live=new Map<string,{projectId:string;items:Item[]}>()
  constructor(private store:Store,private changed:()=>void,private summary:(id:string)=>SessionSummary|undefined) {}
  list():ApexProject[] {return this.store.state.projects ?? []}
  get(id:string):ApexProject {
    const project=this.list().find(project=>project.id===id)
    if(!project)throw new Error('Projet introuvable.')
    return project
  }
  private validate(input:ProjectInput):ProjectInput {
    const value=projectInput(input)
    if(value.cwd && (!isAbsolute(value.cwd) || !existsSync(value.cwd) || !statSync(value.cwd).isDirectory()))throw new Error('Choisis un dossier de travail existant.')
    return value
  }
  create(input:ProjectInput):ApexProject {
    if(this.list().length>=200)throw new Error('La limite de 200 projets est atteinte.')
    const value=this.validate(input),now=Date.now()
    const project={...value,id:randomUUID(),createdAt:now,updatedAt:now,revision:1}
    this.store.state.projects=[...this.list(),project];this.store.save();this.changed();return project
  }
  update(id:string,input:ProjectInput,revision:number):ApexProject {
    const project=this.get(id)
    if(project.revision!==revision)throw new Error('Le projet a changé dans une autre fenêtre. Recharge le contexte avant d’enregistrer.')
    const next={...project,...this.validate(input),revision:revision+1,updatedAt:Date.now()}
    this.store.state.projects=this.list().map(project=>project.id===id?next:project);this.store.save();this.changed();return next
  }
  /** Sidebar order. The stored list is the display order, so a move is one save. */
  move(id:string,targetId:string,placement:'before'|'after'):void {
    if(placement!=='before' && placement!=='after')throw new Error('Position de projet invalide.')
    const projects=this.list(),source=projects.findIndex(project=>project.id===id)
    if(source<0 || !projects.some(project=>project.id===targetId))throw new Error('Ce projet n’est plus dans la liste.')
    if(id===targetId)return
    const next=projects.slice(),[project]=next.splice(source,1)
    next.splice(next.findIndex(item=>item.id===targetId)+(placement==='after'?1:0),0,project)
    this.store.state.projects=next;this.store.save();this.changed()
  }
  remove(id:string):void {
    this.get(id)
    for(const [conversationId,rec] of Object.entries(this.store.state.sessions))if(rec.projectId===id){this.live.delete(conversationId);this.store.patchSession(conversationId,{projectId:undefined,projectMemory:undefined})}
    this.store.state.projects=this.list().filter(project=>project.id!==id);this.store.save();this.changed()
  }
  attach(id:string,projectId:string|null):void {
    if(!this.summary(id) || this.store.session(id).deleted)throw new Error('Conversation introuvable.')
    if(projectId!==null)this.get(projectId)
    if(this.store.session(id).projectId===(projectId ?? undefined))return
    this.live.delete(id)
    this.store.patchSession(id,{projectId:projectId ?? undefined,projectMemory:undefined});this.changed()
  }
  capture(id:string,items:Item[]):void {
    const rec=this.store.session(id),summary=this.summary(id)
    if(!rec.projectId || rec.deleted || !summary || !this.list().some(project=>project.id===rec.projectId))return
    const memory=conversationMemory(items,summary.title,rec.projectMemory)
    if(memory){this.store.patchSession(id,{projectMemory:memory});this.changed()}
  }
  observe(event:RelaisEvent):void {
    if(event.type==='session-removed'){this.live.delete(event.sessionId);return}
    if(event.type!=='session')return
    const id=event.sessionId,rec=this.store.session(id)
    if(!rec.projectId || rec.deleted)return
    if(event.event.type==='items') {
      const patches=event.event.patches.filter(patch=>patch.kind==='user' || patch.kind==='text' || patch.kind==='notice')
      if(!patches.length)return
      let live=this.live.get(id)
      if(!live || live.projectId!==rec.projectId){live={projectId:rec.projectId,items:[]};this.live.set(id,live)}
      // A newly sent prompt starts a fresh capture; keep earlier completed exchanges only in memory.
      const newPrompt=patches.find(patch=>patch.kind==='user' && !live!.items.some(item=>item.id===patch.id))
      if(newPrompt)live.items=[]
      applyPatches(live.items,buildIndex(live.items),patches)
      live.items=live.items.slice(-128)
      if(this.live.size>64)this.live.delete(this.live.keys().next().value!)
    }else if(event.event.type==='turn-done') {
      const live=this.live.get(id)
      this.live.delete(id)
      if(live && !event.event.isError)this.capture(id,live.items)
    }
  }
  context(projectId:string,exclude?:string):ProjectContextView {
    const project=this.get(projectId)
    const memories=Object.entries(this.store.state.sessions).flatMap(([id,rec])=>rec.projectId===projectId && !rec.deleted && rec.projectMemory?[{id,memory:rec.projectMemory}]:[])
    return buildProjectContext(project,memories,exclude)
  }
  forConversation(id:string):string|undefined {
    const projectId=this.store.session(id).projectId
    return projectId && this.list().some(project=>project.id===projectId)?this.context(projectId,id).text:undefined
  }
  interrupted(id:string):void {this.live.delete(id)}
}
