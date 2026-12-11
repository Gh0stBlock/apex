// Organizer groups. An organizer declares the PRs it coordinates; the conversations that created those PRs are
// grouped under it. No other conversation is read into the organizer's model context.
import {canGroupConversation,coordinatedPullRequests,coordinationLinks,type CoordinationRecord} from '../shared/coordination'
import type {SessionSummary} from '../shared/types'
import type {PullRequestOrigins} from './pullRequestOrigins'
import type {Store} from './store'

interface Deps {
  store:Store
  origins:Pick<PullRequestOrigins,'owner'|'refresh'>
  summaries:()=>SessionSummary[]
  exists:(id:string)=>boolean
  changed:()=>void
  wait?:number
}
export interface CoordinationResult {declared:number;groupedConversations:number;createdHere:number;awaitingOrigin:number;invalid:number}

export class Coordination {
  constructor(private deps:Deps) {}

  /** Native transcript ids and handover segments resolve to the visible Apex conversation. */
  private resolver(ids:ReadonlySet<string>):(owner:string|undefined)=>string|undefined {
    const natives=new Map<string,string>()
    for(const [id,rec] of Object.entries(this.deps.store.state.sessions)) {
      if(rec.deleted) continue
      if(rec.claudeSessionId) natives.set(rec.claudeSessionId,id)
      if(rec.threadId) natives.set(rec.threadId,id)
      for(const segment of rec.nativeSegments ?? []) natives.set(segment.nativeId,id)
    }
    return owner=>!owner?undefined:ids.has(owner)?owner:natives.get(owner)
  }

  links(summaries:readonly SessionSummary[]):Map<string,string> {
    const ids=new Set(summaries.map(summary=>summary.id)),resolve=this.resolver(ids)
    const records:CoordinationRecord[]=summaries.map(summary=>{
      const rec=this.deps.store.session(summary.id)
      return {id:summary.id,pullRequests:rec.coordinatedPullRequests,declaredAt:rec.coordinatedAt,coordinatorId:rec.coordinatorId,dismissed:rec.coordinatorDismissed,detached:rec.coordinatorDetached}
    })
    return coordinationLinks(records,url=>resolve(this.deps.origins.owner(url)))
  }

  /** Waits briefly for the origin index; a group completes later when the index or new PR origins catch up. */
  async declare(id:string,value:unknown):Promise<CoordinationResult> {
    if(!this.deps.exists(id)) throw new Error('Conversation introuvable.')
    const {urls,invalid}=coordinatedPullRequests(value)
    const declared=this.deps.store.declareCoordination(id,urls)
    let timer:NodeJS.Timeout | undefined
    await Promise.race([this.deps.origins.refresh().catch(()=>false),new Promise(resolve=>{timer=setTimeout(resolve,this.deps.wait ?? 8000)})])
    if(timer) clearTimeout(timer)
    this.deps.changed()
    const summaries=this.deps.summaries(),resolve=this.resolver(new Set(summaries.map(summary=>summary.id)))
    const owners=declared.map(url=>resolve(this.deps.origins.owner(url)))
    return {declared:declared.length,groupedConversations:summaries.filter(summary=>summary.coordinatorId===id).length,createdHere:owners.filter(owner=>owner===id).length,awaitingOrigin:owners.filter(owner=>!owner).length,invalid}
  }

  /** Explicit placement from the sidebar or any conversation. Detaching stays top-level until a new explicit add. */
  place(id:string,organizerId:string|null):void {
    if(typeof id!=='string' || !id || id.length>256 || (organizerId!==null && (typeof organizerId!=='string' || !organizerId || organizerId.length>256))) throw new Error('Conversation invalide.')
    if(!this.deps.exists(id) || (organizerId && !this.deps.exists(organizerId))) throw new Error('Conversation introuvable.')
    if(organizerId===id) throw new Error('Une conversation ne peut pas s’organiser elle-même.')
    const summaries=this.deps.summaries(),links=this.links(summaries)
    if(organizerId) {
      const source=summaries.find(summary=>summary.id===id),target=summaries.find(summary=>summary.id===organizerId)
      if(!source || !target) throw new Error('Conversation introuvable.')
      if(source.archived!==target.archived) throw new Error('Regroupe les conversations dans la même vue, active ou archivée.')
      if(!canGroupConversation(source,target,links)) throw new Error('Cette conversation organise déjà la conversation choisie.')
      // An explicit move under a conversation takes precedence over the source's top-level pin.
      if(source.pinned) this.deps.store.patchSession(id,{pinned:false})
    }
    this.deps.store.setCoordinator(id,organizerId,links.get(id))
    this.deps.changed()
  }
}
