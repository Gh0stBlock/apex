// One-time, in-memory authorization for the exact funding preview. No signing or broadcasting here.
import {createHash,randomBytes} from 'node:crypto'

export interface FundingPreview {
  requestId:string
  conversationId:string
  context:string
  network:string
  chainId:number
  asset:string
  /** Contract of an allowlisted extra ERC-20 token (absent for native and USDC), shown in the Mac approval dialog; the iPhone card does not show it yet. */
  tokenContract?:string
  amount:string
  from:string
  to:string
  purpose:string
  maxFee:string
  /** Hash of the prepared unsigned transaction, including nonce, destination, calldata and fees. */
  transactionHash:string
}

export interface FundingApproval {
  approvalId:string
  digest:string
  preview:FundingPreview
  expiresAt:number
}

export interface FundingAuthorization {approved:boolean;valid:()=>boolean}
type Pending={approval:FundingApproval;valid:()=>boolean;resolve:(result:FundingAuthorization)=>void;timer:ReturnType<typeof setTimeout>;abort?:()=>void;signal?:AbortSignal}
const safe=(check:()=>boolean):boolean=>{try{return check()===true}catch{return false}}

export class FundingApprovals {
  private pending=new Map<string,Pending>()
  constructor(private readonly now=()=>Date.now(),private readonly ttl=10*60_000) {}

  open(preview:FundingPreview,valid:()=>boolean,signal?:AbortSignal):{approval:FundingApproval;result:Promise<FundingAuthorization>} {
    if(signal?.aborted || !safe(valid))throw Error('Demande annulée avant autorisation.')
    const approvalId=randomBytes(16).toString('base64url')
    // Copy and freeze: neither the caller nor a subscriber can alter what the digest represents.
    const frozen=Object.freeze({...preview})
    const expiresAt=this.now()+this.ttl
    const digest=createHash('sha256').update(JSON.stringify({approvalId,expiresAt,preview:frozen})).digest('hex')
    const approval=Object.freeze({approvalId,digest,preview:frozen,expiresAt})
    let resolve!:(result:FundingAuthorization)=>void
    const result=new Promise<FundingAuthorization>(done=>{resolve=done})
    const timer=setTimeout(()=>this.finish(approvalId,false),this.ttl)
    const pending:Pending={approval,valid,resolve,timer,signal}
    if(signal){pending.abort=()=>this.finish(approvalId,false);signal.addEventListener('abort',pending.abort,{once:true})}
    this.pending.set(approvalId,pending)
    if(signal?.aborted || !safe(valid))this.finish(approvalId,false)
    return {approval,result}
  }

  /** Only live requests are exposed; expiry and cancellation are always refusals. */
  list(conversationId:string):FundingApproval[] {
    const out:FundingApproval[]=[]
    for(const [id,p] of this.pending) {
      if(this.now()>=p.approval.expiresAt || p.signal?.aborted || !safe(p.valid)){this.finish(id,false);continue}
      if(p.approval.preview.conversationId===conversationId)out.push(p.approval)
    }
    return out
  }

  /** The same approval can be consumed only once, including across the Mac and phones. */
  decide(id:string,digest:string,approved:boolean,stillAuthorized:()=>boolean=()=>true):boolean {
    const p=this.pending.get(id)
    if(!p)return false
    if(this.now()>=p.approval.expiresAt || p.signal?.aborted || !safe(p.valid)){this.finish(id,false);return false}
    if(p.approval.digest!==digest)return false
    if(!safe(stillAuthorized))return false
    this.finish(id,approved,stillAuthorized)
    return true
  }

  cancelAll():void {for(const id of [...this.pending.keys()])this.finish(id,false)}

  private finish(id:string,approved:boolean,stillAuthorized:()=>boolean=()=>true):void {
    const p=this.pending.get(id)
    if(!p)return
    this.pending.delete(id)
    clearTimeout(p.timer)
    if(p.abort && p.signal)p.signal.removeEventListener('abort',p.abort)
    p.resolve({approved,valid:()=>approved && !p.signal?.aborted && this.now()<p.approval.expiresAt && safe(p.valid) && safe(stillAuthorized)})
  }
}
