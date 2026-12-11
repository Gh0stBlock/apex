export interface TextDraft {text:string;pending:boolean;recovered?:string}
interface Submission {owner:string;text:string}
export interface SavedTextDrafts {version:1;entries:[string,{text:string;recovered?:string;pendingText?:string}][]}
interface Persistence {read:()=>unknown;write:(value:SavedTextDrafts)=>void}

/** Ownership/send latches survive remounts; optional private persistence restores text, never a dispatch. */
export class TextDrafts {
  private values=new Map<string,TextDraft>()
  private submissions=new Map<string,Submission>()
  private listeners=new Set<()=>void>()
  private empty:TextDraft={text:'',pending:false}
  constructor(private persistence?:Persistence) {
    const saved=persistence?.read() as Partial<SavedTextDrafts>|undefined
    if(saved?.version!==1 || !Array.isArray(saved.entries) || saved.entries.length>512)return
    for(const entry of saved.entries) {
      if(!Array.isArray(entry) || entry.length!==2)continue
      const [owner,draft]=entry
      if(typeof owner!=='string' || !/^[\w:.-]{1,256}$/.test(owner) || !draft || typeof draft.text!=='string')continue
      const recovered=[typeof draft.recovered==='string'?draft.recovered:'',typeof draft.pendingText==='string'?draft.pendingText:''].filter(Boolean).join('\n\n')
      if(draft.text || recovered)this.values.set(owner,{text:draft.text,pending:false,...(recovered?{recovered}:{})})
    }
  }
  get=(owner:string):TextDraft=>this.values.get(owner) ?? this.empty
  subscribe=(listener:()=>void):(()=>void)=>{this.listeners.add(listener);return()=>{this.listeners.delete(listener)}}
  flush():void {
    this.persistence?.write({version:1,entries:[...this.values].map(([owner,draft])=>[owner,{text:draft.text,...(draft.recovered?{recovered:draft.recovered}:{}),...(this.submissions.get(owner)?.text?{pendingText:this.submissions.get(owner)!.text}:{})}])})
  }
  private set(owner:string,next:TextDraft):void {
    if(next.text || next.pending || next.recovered)this.values.set(owner,next);else this.values.delete(owner)
    this.flush()
    for(const listener of this.listeners)listener()
  }
  edit(owner:string,text:string):void {const current=this.get(owner);if(current.text!==text)this.set(owner,{...current,text})}
  begin(owner:string):Submission|undefined {
    if(this.submissions.has(owner))return undefined
    const current=this.get(owner),submission={owner,text:current.text}
    this.submissions.set(owner,submission)
    // Clear synchronously, before an IPC/native startup can echo the submitted message into history.
    this.set(owner,{...current,text:'',pending:true})
    return submission
  }
  finish(submission:Submission,accepted:boolean):void {
    if(this.submissions.get(submission.owner)!==submission)return
    this.submissions.delete(submission.owner)
    const current=this.get(submission.owner)
    if(accepted || !submission.text)this.set(submission.owner,{...current,pending:false})
    else if(!current.text)this.set(submission.owner,{...current,text:submission.text,pending:false})
    else this.set(submission.owner,{...current,pending:false,recovered:[current.recovered,submission.text].filter(Boolean).join('\n\n')})
  }
  recover(owner:string):void {
    const current=this.get(owner)
    if(current.recovered)this.set(owner,{...current,text:[current.recovered,current.text].filter(Boolean).join('\n\n'),recovered:undefined})
  }
}
