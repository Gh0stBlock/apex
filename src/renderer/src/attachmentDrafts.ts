interface KeyedDraft {key:string;status:'loading'|'ready'|'error'}
export interface AttachmentSubmission<T extends KeyedDraft> {owner:string;items:readonly T[]}

/** A window-lifetime collection. Async completions can only replace their original, still-pending slot. */
export class AttachmentDrafts<T extends KeyedDraft> {
  private values=new Map<string,readonly T[]>()
  private listeners=new Set<()=>void>()
  private active=new Set<AttachmentSubmission<T>>()
  private empty:readonly T[]=[]
  get=(owner:string):readonly T[]=>this.values.get(owner) ?? this.empty
  subscribe=(listener:()=>void):(()=>void)=>{this.listeners.add(listener);return()=>{this.listeners.delete(listener)}}
  protected set(owner:string,items:readonly T[]):void {
    if(items.length)this.values.set(owner,items);else this.values.delete(owner)
    for(const listener of this.listeners)listener()
  }
  remove(owner:string,ids:readonly string[]):void {
    const removed=new Set(ids),current=this.get(owner),next=current.filter(item=>!removed.has(item.key))
    if(next.length!==current.length)this.set(owner,next)
  }
  /** Clear submitted attachments synchronously with text, keeping a rollback snapshot if the send fails. */
  begin(owner:string,ids:readonly string[]):AttachmentSubmission<T> {
    const taken=new Set(ids),current=this.get(owner)
    const items:T[]=[],remaining:T[]=[]
    for(const item of current) (taken.has(item.key)?items:remaining).push(item)
    const submission:AttachmentSubmission<T>={owner,items}
    if(items.length) {
      this.active.add(submission)
      this.set(owner,remaining)
    }
    return submission
  }
  finish(submission:AttachmentSubmission<T>,accepted:boolean):void {
    if(!this.active.delete(submission) || accepted || !submission.items.length)return
    const current=this.get(submission.owner),existing=new Set(current.map(item=>item.key))
    const restored=submission.items.filter(item=>!existing.has(item.key))
    if(restored.length)this.set(submission.owner,[...restored,...current])
  }
  protected replaceLoading(owner:string,id:string,next:T):void {
    if(this.get(owner).some(item=>item.key===id && item.status==='loading'))this.set(owner,this.get(owner).map(item=>item.key===id?next:item))
  }
}
