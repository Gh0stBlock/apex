import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { antigravityWorkspace } from '../src/main/antigravity'
import { AntigravityRpc } from '../src/main/antigravityRpc'
import { WalletFunding, type FundingRequest } from '../src/main/walletFunding'
import type { FundingPreview } from '../src/main/fundingApprovals'
import type { JsonRpcProvider } from 'ethers'
import { BrowserMcp } from '../src/main/browserMcp'

// Native ACP only negotiates metadata. The bridge funding check uses an isolated ledger and a fake chain.
it.skipIf(!process.env.APEX_ACP_BIN || !process.env.APEX_ACP_PROFILE)('discovers Apex tools on native Antigravity creation and resume using fresh scoped credentials', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'apex-acp-tools-'))
  const id = 'test-google-tools', scope = { conversationId:id, accountId:'test-google' }
  const signer = { info:{address:'0x0000000000000000000000000000000000000011',portfolioUrl:''}, signTransaction:vi.fn(async()=>{throw Error('Signing is disabled in this fixture')}) }
  const approve = vi.fn(async(_preview:FundingPreview)=>false)
  const chain = {
    getNetwork:async()=>({chainId:999n}),getCode:async()=>'0x',getBalance:async()=>10n**18n,getTransactionCount:async()=>0,
    getFeeData:async()=>({gasPrice:20n}),call:async()=>'0x'+(1000000n).toString(16).padStart(64,'0'),estimateGas:async()=>30000n,
    broadcastTransaction:vi.fn(),destroy:vi.fn()
  }
  const funding = new WalletFunding(cwd,signer,approve,()=>chain as unknown as JsonRpcProvider)
  const execute = vi.fn(async (name:string,args:Record<string,any>)=>{
    const context={conversationId:args.conversation_id,label:'Google subscription fixture',valid:()=>true}
    const record = name==='test_wallet_request_funds' ? await funding.request(args as FundingRequest,context)
      : name==='test_wallet_status' ? await funding.status(args.request_id,context)
      : name==='test_wallet_verify_return' ? await funding.verifyReturn(args.request_id,args.transaction_hash,context)
      : undefined
    if (!record) throw Error('Unexpected fixture tool')
    return {content:[{type:'text',text:JSON.stringify(record)}]}
  })
  const list = vi.fn(() => true)
  const bridge = new BrowserMcp(execute, (credential,conversationId)=>credential.accountId===scope.accountId && conversationId===id, cwd, list)
  let sessionId: string | undefined
  try {
    for (const method of ['session/new', 'session/resume']) {
      const rpc = await AntigravityRpc.open(process.env.APEX_ACP_BIN!, cwd, process.env.APEX_ACP_PROFILE!, {}, method==='session/resume'?'bypassPermissions':'default')
      try {
        const init = await rpc.request<{protocolVersion:number;agentCapabilities:{sessionCapabilities:{resume:object}}}>('initialize', {
          protocolVersion:1, clientCapabilities:{mcp:{http:true}}, clientInfo:{name:'apex-validation',version:'1'}
        })
        expect(init.protocolVersion).toBe(1)
        expect(init.agentCapabilities.sessionCapabilities.resume).toBeDefined()
        const connection=await bridge.connection(scope)
        const advertised=await fetch(connection.url,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+connection.token},
          body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}})})
        expect((await advertised.json()).result.tools.map((tool:{name:string})=>tool.name)).toEqual(expect.arrayContaining([
          'test_wallet_info','test_wallet_request_funds','test_wallet_status','test_wallet_verify_return',
          'create_grouped_conversation','send_conversation_message','read_conversation_inbox','configure_conversation','get_conversation_options','move_conversations','manage_conversation','delete_conversation'
        ]))
        const config = antigravityWorkspace(id, connection, 'List available tools for this local validation.')
        list.mockClear()
        const response = await rpc.request<{sessionId?:string}>(method, { cwd, ...config, ...(sessionId ? {sessionId} : {}) })
        sessionId ??= response.sessionId
        expect(sessionId).toBeTruthy()
        await vi.waitFor(() => expect(list).toHaveBeenCalled(), { timeout:8000 })
        if(method==='session/new')expect(execute).not.toHaveBeenCalled()
        const call=async(name:string,args:Record<string,unknown>)=>{
          const result=await fetch(connection.url,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+connection.token},
            body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name,arguments:{conversation_id:id,...args}}})})
          return (await result.json()).result
        }
        const request={request_id:'google_usdc_fixture',chain_id:999,asset:'USDC',amount:'0.25',to:'0x0000000000000000000000000000000000000012',purpose:'Test fixture'}
        const result=await call('test_wallet_request_funds',request)
        expect(JSON.parse(result.content[0].text)).toMatchObject({owner:id,asset:'USDC',status:'denied'})
        expect(approve).toHaveBeenCalledTimes(1)
        expect(approve.mock.calls[0][0]).toMatchObject({conversationId:id,amount:'0.25',chainId:999,asset:'USDC',to:request.to})
        expect(JSON.parse((await call('test_wallet_status',{request_id:request.request_id})).content[0].text).status).toBe('denied')
        expect((await call('test_wallet_status',{request_id:request.request_id,conversation_id:'different-chat'})).isError).toBe(true)
        expect((await call('test_wallet_verify_return',{request_id:request.request_id,transaction_hash:'0x'+'a'.repeat(64)})).isError).toBe(true)
        expect(signer.signTransaction).not.toHaveBeenCalled()
        expect(chain.broadcastTransaction).not.toHaveBeenCalled()
        await rpc.request('session/close',{sessionId},3000)
      } finally {
        rpc.close()
        bridge.revokeConversation(id)
      }
    }
  } finally {
    bridge.close()
    rmSync(cwd, {recursive:true,force:true})
  }
}, 60000)
