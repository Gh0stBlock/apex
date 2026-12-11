import {describe,expect,it} from 'vitest'
import {FundingApprovals,type FundingPreview} from '../src/main/fundingApprovals'

const preview:FundingPreview={requestId:'request_123',conversationId:'chat',context:'Test',network:'Arbitrum',chainId:42161,
  asset:'USDC',amount:'10',from:'0xsource',to:'0xdestination',purpose:'Test',maxFee:'0.001 ETH',transactionHash:'0x123'}

describe('funding approval',()=>{
  it('binds the preview, accepts it once, and never authorizes a second claimant',async()=>{
    const approvals=new FundingApprovals(),request=approvals.open(preview,()=>true)
    preview.amount='100'
    expect(approvals.list('chat')[0].preview.amount).toBe('10')
    expect(approvals.list('other')).toEqual([])
    expect(approvals.decide(request.approval.approvalId,'bad digest',true)).toBe(false)
    expect(approvals.decide(request.approval.approvalId,request.approval.digest,true)).toBe(true)
    expect(approvals.decide(request.approval.approvalId,request.approval.digest,true)).toBe(false)
    expect((await request.result).approved).toBe(true)
    preview.amount='10'
  })
  it('refuses expired, cancelled, or no-longer-valid requests',async()=>{
    let now=10,valid=true
    const approvals=new FundingApprovals(()=>now,100)
    const first=approvals.open(preview,()=>valid)
    now=110
    expect(approvals.decide(first.approval.approvalId,first.approval.digest,true)).toBe(false)
    expect((await first.result).approved).toBe(false)
    const second=approvals.open(preview,()=>valid)
    valid=false
    expect(approvals.list('chat')).toEqual([])
    expect((await second.result).approved).toBe(false)
    valid=true
    const signal=new AbortController(),third=approvals.open(preview,()=>valid,signal.signal)
    signal.abort()
    expect((await third.result).approved).toBe(false)
    expect(approvals.decide(third.approval.approvalId,third.approval.digest,true)).toBe(false)
  })
  it('invalidates a consumed decision when the authorizing device is revoked or it expires',async()=>{
    let now=0,device=true
    const approvals=new FundingApprovals(()=>now,100)
    const first=approvals.open(preview,()=>true)
    expect(approvals.decide(first.approval.approvalId,first.approval.digest,true,()=>device)).toBe(true)
    const decision=await first.result
    expect(decision.valid()).toBe(true)
    device=false
    expect(decision.valid()).toBe(false)
    device=true;now=100
    expect(decision.valid()).toBe(false)
  })
})
