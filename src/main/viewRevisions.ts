import type {SessionSummary} from '../shared/types'

/**
 * One revision counter per conversation, shared by its session events and its summaries, so a window can tell which
 * of two views is newer. A summary keeps its revision while its content is unchanged and nothing newer was sent for
 * that conversation: windows then keep the summary object they already have, and its sidebar row does not re-render.
 */
export class ViewRevisions {
  private readonly revisions=new Map<string,number>()
  /** Last summary content sent with a revision, by conversation. */
  private readonly sent=new Map<string,{json:string;revision:number}>()
  /** Versioned copy last returned for a summary object: summary objects are replaced, never changed, when content changes. */
  private readonly versioned=new WeakMap<SessionSummary,SessionSummary>()
  next(id:string):number {const revision=(this.revisions.get(id) ?? 0)+1;this.revisions.set(id,revision);return revision}
  /** True when summary() would return the same versioned copy as last time: same content, nothing newer sent. */
  unchanged(summary:SessionSummary):boolean {
    const cached=this.versioned.get(summary)
    return !!cached && cached.revision===this.revisions.get(summary.id) && this.sent.get(summary.id)?.revision===cached.revision
  }
  summary(summary:SessionSummary):SessionSummary {
    if(this.unchanged(summary))return this.versioned.get(summary)!
    const json=JSON.stringify(summary),last=this.sent.get(summary.id)
    let revision=last?.revision
    if(last?.json!==json || last.revision!==this.revisions.get(summary.id)) {
      revision=this.next(summary.id)
      this.sent.set(summary.id,{json,revision})
    }
    const result={...summary,revision}
    this.versioned.set(summary,result)
    return result
  }
  /** Versions a full catalog and drops cached serialized summaries for conversations no longer present. */
  catalog(sessions:readonly SessionSummary[]):SessionSummary[] {
    const live=new Set<string>()
    const out=sessions.map(summary=>{live.add(summary.id);return this.summary(summary)})
    for(const id of this.sent.keys())if(!live.has(id))this.sent.delete(id)
    const limit=live.size+1024
    if(this.revisions.size>limit)for(const id of this.revisions.keys()){
      if(this.revisions.size<=limit)break
      if(!live.has(id))this.revisions.delete(id)
    }
    return out
  }
}
