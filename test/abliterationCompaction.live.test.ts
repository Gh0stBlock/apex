// Real CLI, synthetic loopback API and fixture credentials only. No GUI or paid request.
import {createServer,type ServerResponse} from 'node:http'
import {mkdtempSync,mkdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {expect,it} from 'vitest'
import {AbliterationAccounts} from '../src/main/abliterationAccounts'
import {ClaudeProcess} from '../src/main/claudeProcess'
import {claudeBin} from '../src/main/env'
import {Store} from '../src/main/store'
import type {Account} from '../src/shared/types'
import {handoffContext,promptWithHandoff} from '../src/shared/handoff'

for(const mode of ['spawn','resume','failed-compaction'] as const) {
it.skipIf(process.env.APEX_TEST_ABLITERATION_CLI!=='1')(`compacts a nearly full Abliteration context (${mode}) before the next answer`,async()=>{
  const dir=mkdtempSync(join(tmpdir(),'apex-api-compaction-')),configDir=join(dir,'config')
  mkdirSync(configDir)
  const settingsFile=join(dir,'shared-settings.json');writeFileSync(settingsFile,'{}')
  symlinkSync(settingsFile,join(configDir,'settings.json'))
  const model='abliterated-model-large-flash',key='ak_loopback_fixture_only_00000000',store=new Store(dir)
  const account:Account={id:'ab-fixture',provider:'abliteration',kind:'profile',configDir,label:'Fixture',letter:'F',color:'#000',loggedIn:true,models:[{value:model,label:'Fixture',contextLength:1048576}]}
  store.state.accounts.push(account)
  const service=new AbliterationAccounts({store,vault:{get:()=>key} as any,changed:()=>{},ensureProfile:()=>[]})
  const requests:any[]=[],events:any[]=[],counts:number[]=[]
  const recovering=mode!=='spawn'
  let rejectedCompactions=0
  let contextTokens=100
  const stream=(res:ServerResponse,text:string,inputTokens:number,stopReason:string)=>{
    contextTokens=inputTokens+380
    const send=(event:string,data:unknown)=>res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'})
    send('message_start',{type:'message_start',message:{id:`msg_${randomUUID()}`,type:'message',role:'assistant',model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:4,cache_read_input_tokens:inputTokens-4,cache_creation_input_tokens:0,output_tokens:0}}})
    send('content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}})
    send('content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text}})
    send('content_block_stop',{type:'content_block_stop',index:0})
    send('message_delta',{type:'message_delta',delta:{stop_reason:stopReason,stop_sequence:null},usage:{output_tokens:380}})
    send('message_stop',{type:'message_stop'});res.end()
  }
  const server=createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk
    if(req.url?.includes('count_tokens')){counts.push(contextTokens);res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({input_tokens:contextTokens}));return}
    if(!req.url?.startsWith('/v1/messages')){res.writeHead(404);res.end('{}');return}
    const input=JSON.parse(body);requests.push(input)
    const recovered=JSON.stringify(input.messages).includes('APEX_RECOVERY_CONTEXT')
    if(mode==='failed-compaction' && requests.length>4 && !recovered) {
      rejectedCompactions++
      res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({type:'error',error:{type:'invalid_request_error',message:'Request exceeds the model context window.'}}));return
    }
    const large=requests.length<=(recovering?4:1)
    stream(res,large?'Fixture context is now nearly full.':'<summary>Keep APEX_CONTEXT_OK. No tools or external actions have run.</summary> APEX_CONTEXT_OK',large?1048196:100,large && recovering?'max_tokens':'end_turn')
  })
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  const address=server.address();if(!address || typeof address==='string')throw Error('Fixture server failed')
  const bin=await claudeBin();if(!bin)throw Error('Official Claude CLI unavailable')
  const env=service.environment(account,model,{PATH:process.env.PATH,HOME:dir,CLAUDE_CONFIG_DIR:configDir,DISABLE_AUTOUPDATER:'1'})
  if(recovering)delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  env.ANTHROPIC_BASE_URL=`http://127.0.0.1:${address.port}`
  let proc=new ClaudeProcess({bin,cwd:dir,env,apiKey:key,sessionId:randomUUID(),resume:false,model:`${model}[1m]`,effort:'high',mode:'default',settings:{disableAllHooks:true,fastMode:false}})
  proc.on('message',message=>events.push(message))
  const turn=(text:string)=>new Promise<any>((resolve,reject)=>{
    const timer=setTimeout(()=>{proc.removeListener('message',listener);reject(Error('Loopback compaction timed out'))},45000)
    const listener=(message:any)=>{if(message.type==='result'){clearTimeout(timer);proc.removeListener('message',listener);resolve(message)}}
    proc.on('message',listener)
    if(!proc.sendUser(text,randomUUID())){clearTimeout(timer);proc.removeListener('message',listener);reject(Error('Fixture message was not sent'))}
  })
  try {
    proc.start();await proc.request('initialize',{},20000)
    if(mode==='spawn') {
      const status=await turn('/autocompact')
      expect(status.result).toContain('786.4k tokens (from CLAUDE_CODE_AUTO_COMPACT_WINDOW)')
      expect(requests).toHaveLength(0)
    }
    expect((await turn('Report the fixture state.')).is_error).toBe(recovering)
    if(recovering) {
      expect(events.some(event=>event.type==='assistant' && event.error==='max_output_tokens')).toBe(true)
      writeFileSync(settingsFile,JSON.stringify({modelSettings:{[`${model}[1m]`]:{autoCompactWindow:786432}}}))
      await proc.stop(500)
      proc=new ClaudeProcess({...proc.spec,resume:true})
      proc.on('message',message=>events.push(message))
      proc.start();await proc.request('initialize',{},20000)
      events.length=0
    }
    expect((await turn('Continue the fixture.')).is_error).toBe(mode==='failed-compaction')
    if(mode==='failed-compaction') {
      expect(rejectedCompactions).toBeGreaterThan(0)
      expect(events.some(event=>JSON.stringify(event).includes('automatic compaction failed'))).toBe(true)
      const oldSession=proc.spec.sessionId
      const context=handoffContext([{id:'original',kind:'user',text:'APEX_RECOVERY_CONTEXT: inspect current state, never replay completed actions.'},{id:'hidden',kind:'thinking',text:'Hidden reasoning is not a recovery prompt.'}],dir,'Abliteration')
      expect(context).not.toContain('Hidden reasoning is not')
      await proc.stop(500)
      proc=new ClaudeProcess({...proc.spec,sessionId:randomUUID(),resume:false})
      expect(proc.spec.sessionId).not.toBe(oldSession)
      proc.on('message',message=>events.push(message))
      proc.start();await proc.request('initialize',{},20000);events.length=0
      const recovered=await turn(promptWithHandoff('Report the fixture status only.',context))
      expect(recovered.is_error).toBe(false)
      expect(recovered.result).toContain('APEX_CONTEXT_OK')
      expect(JSON.stringify(requests.at(-1).messages).length).toBeLessThan(65536)
    } else {
      const compacted=events.some(event=>event.type==='system' && event.subtype==='compact_boundary')
      expect(compacted,JSON.stringify({counts,requests:requests.length,window:env.CLAUDE_CODE_AUTO_COMPACT_WINDOW})).toBe(true)
    }
    expect(requests.length).toBeGreaterThanOrEqual(3)
    expect(requests.every(request=>request.model===model)).toBe(true)
    expect(requests[0].max_tokens).toBe(32000)
    expect(events.some(event=>event.type==='assistant' && event.error==='max_output_tokens')).toBe(false)
  } finally {
    await proc.stop(500);store.flush();server.closeAllConnections()
    await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(dir,{recursive:true,force:true})
  }
},120000)
}
