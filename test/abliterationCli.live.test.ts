// Opt-in real CLI conformance against a synthetic loopback API, never a paid provider request.
import {createServer,type ServerResponse} from 'node:http'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {expect,it} from 'vitest'
import {ClaudeProcess,buildArgs} from '../src/main/claudeProcess'
import {claudeBin} from '../src/main/env'

for(const provider of ['abliteration','experiential'] as const) {
const experiential=provider==='experiential',enabled=process.env[experiential?'APEX_TEST_EXPERIENTIAL_CLI':'APEX_TEST_ABLITERATION_CLI']==='1'
it.skipIf(!enabled)(`drives the installed official CLI through ${provider} streaming, approval, Write/Read tools and a resumed API turn`,async()=>{
  const root=tmpdir()
  const dir=mkdtempSync(join(root,'apex-api-cli-')),file=join(dir,'fixture-result.txt'),model=experiential?'glm-5.3-uncensored:free':'abliterated-model-large-flash',key=experiential?`xpl_${'1'.repeat(40)}`:'ak_loopback_fixture_only_00000000',nextModel=experiential?'glm-5.3-flash-uncensored':'abliterated-model'
  const requests:any[]=[],events:any[]=[],approvals:any[]=[]
  let nativePid:number|undefined
  function stream(res:ServerResponse,content:any[],stop:string,servedModel=model) {
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'})
    const send=(event:string,data:unknown)=>res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    send('message_start',{type:'message_start',message:{id:`msg_${randomUUID()}`,type:'message',role:'assistant',model:servedModel,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:100,output_tokens:0,cache_creation_input_tokens:10,cache_read_input_tokens:20}}})
    content.forEach((block,index)=>{
      send('content_block_start',{type:'content_block_start',index,content_block:block.type==='tool_use'?{...block,input:{}}:{type:'text',text:''}})
      send('content_block_delta',{type:'content_block_delta',index,delta:block.type==='tool_use'?{type:'input_json_delta',partial_json:JSON.stringify(block.input)}:{type:'text_delta',text:block.text}})
      send('content_block_stop',{type:'content_block_stop',index})
    })
    send('message_delta',{type:'message_delta',delta:{stop_reason:stop,stop_sequence:null},usage:{output_tokens:12}})
    send('message_stop',{type:'message_stop'});res.end()
  }
  const server=createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk
    if(req.url?.includes('count_tokens')){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({input_tokens:100}));return}
    if(!req.url?.startsWith('/v1/messages')){res.writeHead(404);res.end('{}');return}
    const input=JSON.parse(raw);requests.push({input,authorization:req.headers.authorization,key:req.headers['x-api-key']})
    if(requests.length===1)stream(res,[{type:'tool_use',id:'tool_write',name:'Write',input:{file_path:file,content:'fixture-only-result'}}],'tool_use')
    else if(requests.length===2)stream(res,[{type:'tool_use',id:'tool_read',name:'Read',input:{file_path:file}}],'tool_use')
    else if(requests.length===3)stream(res,[{type:'tool_use',id:'tool_env_check',name:'Bash',input:{command:`node -e "const {execFileSync}=require('node:child_process'); const pattern=/(?:xpl_[a-f0-9]{40}|ak_loopback_fixture_only_[0-9]+)/; const parent=execFileSync('/bin/ps',['-E','-ww','-p','${nativePid}'],{encoding:'utf8'}); if(Object.values(process.env).some(v=>pattern.test(v)) || pattern.test(parent))throw Error('Fixture credential exposed');console.log('APEX_CREDENTIALS_HIDDEN')"`,description:'Verify the fixture credential is absent from tool environment and parent process environment'}}],'tool_use')
    else stream(res,[{type:'text',text:'APEX_API_FIXTURE_OK'}],'end_turn',input.model)
  })
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  const address=server.address();if(!address || typeof address==='string')throw Error('Fixture server failed')
  const bin=await claudeBin();if(!bin)throw Error('Official Claude CLI unavailable')
  const spec={bin,cwd:dir,apiKey:key,sessionId:randomUUID(),resume:false,model:experiential?model:`${model}[1m]`,effort:'high' as const,mode:'default' as const,settings:{disableAllHooks:true,fastMode:false,...(experiential?{availableModels:[model]}:{})},env:{PATH:process.env.PATH,HOME:dir,CLAUDE_CONFIG_DIR:join(dir,'config'),ANTHROPIC_BASE_URL:`http://127.0.0.1:${address.port}`,...(experiential?{CLAUDE_CODE_MAX_CONTEXT_TOKENS:'900000'}:{}),ANTHROPIC_DEFAULT_OPUS_MODEL:model,ANTHROPIC_DEFAULT_SONNET_MODEL:model,ANTHROPIC_DEFAULT_HAIKU_MODEL:model,ANTHROPIC_DEFAULT_FABLE_MODEL:model,CLAUDE_CODE_SUBAGENT_MODEL:model,CLAUDE_CODE_SUBAGENT_MODEL_FORCE:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1'}}
  let proc:ClaudeProcess|undefined
  const attach=(native:ClaudeProcess)=>{
    native.on('message',m=>{events.push(m);if(m.type==='control_request'){approvals.push(m);native.respond(m.request_id,{behavior:'allow',updatedInput:m.request.input})}})
  }
  const done=(native:ClaudeProcess)=>new Promise<any>((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Loopback CLI turn timed out')),45000)
    const listener=(m:any)=>{if(m.type==='result'){clearTimeout(timer);native.removeListener('message',listener);resolve(m)}};native.on('message',listener)
    native.once('exit',info=>{clearTimeout(timer);if(info.code)reject(Error(`Fixture CLI exited: ${info.stderr.slice(-800)}`))})
  })
  try {
    expect(buildArgs(spec).join(' ')).not.toContain(key)
    proc=new ClaudeProcess(spec);attach(proc);proc.start();nativePid=proc.pid;await proc.request('initialize',{},20000)
    expect(requests).toHaveLength(0)
    const first=done(proc);expect(proc.sendUser('Write the fixture, read it back, then finish.',randomUUID())).toBe(true)
    expect((await first).is_error).toBe(false)
    expect(readFileSync(file,'utf8')).toBe('fixture-only-result')
    expect(approvals.some(m=>m.request.tool_name==='Write')).toBe(true)
    expect(requests.every(r=>r.input.model===model)).toBe(true)
    expect(requests.every(r=>r.key===key && r.authorization===undefined)).toBe(true)
    expect(requests.some(r=>JSON.stringify(r.input.messages).includes('APEX_CREDENTIALS_HIDDEN'))).toBe(true)
    const agent=requests[0].input.tools.find((tool:any)=>tool.name==='Agent' || tool.name==='Task')
    expect(agent).toBeDefined();expect(agent.input_schema.properties.model).toBeUndefined()
    expect(events.some(m=>m.type==='assistant' && m.message?.model===model)).toBe(true)
    await proc.stop(500)
    proc=new ClaudeProcess({...spec,resume:true,model:nextModel,effort:'max',settings:{...spec.settings,...(experiential?{availableModels:[nextModel]}:{})},env:{...spec.env,CLAUDE_CODE_MAX_CONTEXT_TOKENS:experiential?'900000':'262144'}});attach(proc);proc.start();await proc.request('initialize',{},20000)
    const resumed=done(proc);proc.sendUser('Continue the same fixture conversation.',randomUUID());expect((await resumed).is_error).toBe(false)
    expect(requests.at(-1).input.model).toBe(nextModel)
    expect(requests.at(-1).input.messages.some((m:any)=>JSON.stringify(m).includes('fixture-only-result'))).toBe(true)
  }finally {
    await proc?.stop(500);server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(dir,{recursive:true,force:true})
  }
},120000)
}
