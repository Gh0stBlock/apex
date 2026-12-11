// Opt-in real Codex app-server conformance against a loopback Responses API. No OpenAI request,
// no ChatGPT login, no user thread. APEX_CODEX_BIN selects the official binary to check.
import {createServer,type ServerResponse} from 'node:http'
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {expect,it,vi} from 'vitest'
import {CodexServer,type CodexRpc} from '../src/main/codexRpc'
import {CodexAccounts} from '../src/main/codexAccounts'
import {CodexSessions} from '../src/main/codexSessions'
import {Store} from '../src/main/store'
import type {RelaisEvent} from '../src/shared/types'

function loopbackResponses(){
  const bodies:any[]=[];let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve})
  const sse=(res:ServerResponse,events:any[])=>{for(const event of events)res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)}
  const usage={input_tokens:10,input_tokens_details:null,output_tokens:5,output_tokens_details:null,total_tokens:15}
  const server=createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk
    if(req.method!=='POST' || !req.url?.endsWith('/responses')){res.writeHead(404);res.end('{}');return}
    const number=bodies.push(JSON.parse(raw)),id=`resp_${number}`
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'})
    sse(res,[{type:'response.created',response:{id}}])
    if(number===1)await Promise.race([held,new Promise(resolve=>setTimeout(resolve,20000))])
    sse(res,[{type:'response.output_item.done',item:{type:'message',role:'assistant',id:`msg_${number}`,content:[{type:'output_text',text:number===1?'FIRST_ANSWER':'STEER_SEEN'}]}},{type:'response.completed',response:{id,usage}}]);res.end()
  })
  return {bodies,release:()=>release(),listen:async()=>{await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address();if(!address || typeof address==='string')throw Error('Loopback unavailable');return address.port},close:async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}}
}
const providerArgs=(port:number)=>['-c','model_provider="loopback"','-c','model_providers.loopback.name="loopback"','-c',`model_providers.loopback.base_url="http://127.0.0.1:${port}/v1"`,'-c','model_providers.loopback.wire_api="responses"','-c','model_providers.loopback.env_key="APEX_FIXTURE_KEY"','-c','model_providers.loopback.requires_openai_auth=false']

it.skipIf(!process.env.APEX_CODEX_BIN)('lets Apex send a second message during a real Codex turn, confirmed once, without a second turn',async()=>{
  const dir=mkdtempSync(join((process.env.TMPDIR ?? '/tmp'),'apex-codex-steer-sessions-'));mkdirSync(join(dir,'codex'))
  const api=loopbackResponses(),port=await api.listen(),events:RelaisEvent[]=[],calls:string[]=[]
  const real=new CodexServer(process.env.APEX_CODEX_BIN!,{PATH:'/usr/bin:/bin',HOME:dir,CODEX_HOME:join(dir,'codex'),APEX_FIXTURE_KEY:'fixture-not-a-real-key'},providerArgs(port))
  // Only ChatGPT account metadata is synthetic (no login exists); every thread/turn call reaches the real engine.
  const synthetic:Record<string,any>={'account/read':{account:{type:'chatgpt',email:'fixture@example.test',planType:'pro'}},'model/list':{data:[{model:'fixture-model',displayName:'Fixture',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'low'}],defaultReasoningEffort:'low'}]},'account/rateLimits/read':{}}
  const proxy:CodexRpc={get alive(){return real.alive},start:()=>real.start(),stop:()=>real.stop(),respond:(id,result)=>real.respond(id,result),reject:(id,message)=>real.reject(id,message),
    call:async(method,params,timeout)=>{calls.push(method);return method in synthetic?synthetic[method]:real.call(method,params,timeout)},on(event,listener){real.on(event,listener);return this}}
  const store=new Store(dir),accounts=new CodexAccounts({store,changed:()=>undefined,openLogin:async()=>undefined,spawn:async()=>proxy})
  const account=accounts.create({label:'Fixture',color:'#000',letter:'F'}),codex=new CodexSessions({store,accounts,changed:()=>undefined,emit:event=>events.push(event),notify:()=>undefined})
  try{
    await accounts.refresh(account.id)
    const id=await codex.startSession({cwd:dir,accountId:account.id,model:'fixture-model',effort:'low',permissionMode:'plan'},'FIRST_PROMPT',[])
    await vi.waitFor(()=>expect(api.bodies).toHaveLength(1),{timeout:20000,interval:50})
    expect(codex.summary(id)?.status).toBe('running')
    await codex.send(id,'STEERED_PROMPT')
    api.release()
    await vi.waitFor(()=>expect(events.some(event=>event.type==='session' && event.event.type==='turn-done')).toBe(true),{timeout:30000,interval:50})
    const items=(await codex.snapshot(id)).items,users=items.filter(item=>item.kind==='user')
    const result={users:users.map(item=>item.kind==='user' && {text:item.text,delivery:item.delivery ?? 'sent'}),answers:items.filter(item=>item.kind==='text').map(item=>item.kind==='text' && item.text),turnStarts:calls.filter(method=>method==='turn/start').length,turnSteers:calls.filter(method=>method==='turn/steer').length,requests:api.bodies.length,steeredTextInFollowUp:JSON.stringify(api.bodies.at(-1)?.input ?? []).includes('STEERED_PROMPT'),realProviderRequests:0}
    console.log(JSON.stringify(result))
    expect(result.users).toEqual([{text:'FIRST_PROMPT',delivery:'sent'},{text:'STEERED_PROMPT',delivery:'sent'}])
    expect(result.turnStarts).toBe(1);expect(result.turnSteers).toBe(1);expect(result.steeredTextInFollowUp).toBe(true)
    // Observed official behavior: steering aborts the text being sampled and re-samples with the new
    // input in the same turn. The final answer takes the added message into account.
    expect(result.answers.at(-1)).toBe('STEER_SEEN')
  }finally{api.release();await codex.shutdown();store.flush();await api.close();rmSync(dir,{recursive:true,force:true})}
},90000)

it.skipIf(!process.env.APEX_CODEX_BIN)('accepts input during an active turn with turn/steer and records it with its client id',async()=>{
  const dir=mkdtempSync(join((process.env.TMPDIR ?? '/tmp'),'apex-codex-steer-'));mkdirSync(join(dir,'codex'))
  const bodies:any[]=[],notifications:any[]=[];let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve})
  const sse=(res:ServerResponse,events:any[])=>{for(const event of events)res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)}
  const usage={input_tokens:10,input_tokens_details:null,output_tokens:5,output_tokens_details:null,total_tokens:15}
  const loopback=createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk
    if(req.method!=='POST' || !req.url?.endsWith('/responses')){res.writeHead(404);res.end('{}');return}
    const body=JSON.parse(raw),number=bodies.push(body),id=`resp_${number}`
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'})
    sse(res,[{type:'response.created',response:{id}}])
    if(number===1)await Promise.race([held,new Promise(resolve=>setTimeout(resolve,20000))])
    sse(res,[{type:'response.output_item.done',item:{type:'message',role:'assistant',id:`msg_${number}`,content:[{type:'output_text',text:number===1?'FIRST_ANSWER':'STEER_SEEN'}]}},{type:'response.completed',response:{id,usage}}]);res.end()
  })
  await new Promise<void>(resolve=>loopback.listen(0,'127.0.0.1',resolve))
  const address=loopback.address();if(!address || typeof address==='string')throw Error('Loopback unavailable')
  const provider=['-c','model_provider="loopback"','-c','model_providers.loopback.name="loopback"','-c',`model_providers.loopback.base_url="http://127.0.0.1:${address.port}/v1"`,'-c','model_providers.loopback.wire_api="responses"','-c','model_providers.loopback.env_key="APEX_FIXTURE_KEY"','-c','model_providers.loopback.requires_openai_auth=false']
  const server=new CodexServer(process.env.APEX_CODEX_BIN!,{PATH:'/usr/bin:/bin',HOME:dir,CODEX_HOME:join(dir,'codex'),APEX_FIXTURE_KEY:'fixture-not-a-real-key'},provider)
  server.on('notification',message=>notifications.push(message))
  try{
    await server.start()
    const thread=(await server.call('thread/start',{cwd:dir,model:'fixture-model',approvalPolicy:'never',sandbox:'read-only',ephemeral:true})).thread.id
    const first=randomUUID(),steer=randomUUID()
    const started=await server.call('turn/start',{threadId:thread,clientUserMessageId:first,input:[{type:'text',text:'FIRST_PROMPT',text_elements:[]}]})
    await vi.waitFor(()=>expect(bodies).toHaveLength(1),{timeout:20000,interval:50})
    const steered=await server.call('turn/steer',{threadId:thread,expectedTurnId:started.turn.id,clientUserMessageId:steer,input:[{type:'text',text:'STEERED_PROMPT',text_elements:[]}]})
    let rejected=''
    try{await server.call('turn/steer',{threadId:thread,expectedTurnId:'not-the-active-turn',input:[{type:'text',text:'WRONG_TURN',text_elements:[]}]})}catch(error){rejected=(error as Error).message}
    release()
    await vi.waitFor(()=>expect(notifications.some(n=>n.method==='turn/completed')).toBe(true),{timeout:30000,interval:50})
    const users=notifications.filter(n=>['item/started','item/completed'].includes(n.method) && n.params.item?.type==='userMessage')
    const completions=notifications.filter(n=>n.method==='turn/completed')
    const result={steerTurnId:steered.turnId,sameTurn:steered.turnId===started.turn.id,wrongTurnRejected:!!rejected,rejection:rejected.slice(0,200),
      userItems:users.map(n=>({method:n.method,clientId:n.params.item.clientId,turnId:n.params.turnId})),requests:bodies.length,
      steeredTextInFollowUp:JSON.stringify(bodies.at(-1)?.input ?? []).includes('STEERED_PROMPT'),turnsCompleted:completions.map(n=>({id:n.params.turn.id,status:n.params.turn.status})),realProviderRequests:0}
    console.log(JSON.stringify(result))
    expect(result.sameTurn).toBe(true);expect(result.wrongTurnRejected).toBe(true);expect(result.steeredTextInFollowUp).toBe(true)
    expect(users.some(n=>n.method==='item/completed' && n.params.item.clientId===steer)).toBe(true)
    expect(completions).toHaveLength(1)
  }finally{release?.();await server.stop();loopback.closeAllConnections();await new Promise<void>(resolve=>loopback.close(()=>resolve()));rmSync(dir,{recursive:true,force:true})}
},90000)
