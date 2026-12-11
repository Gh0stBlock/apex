import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {randomUUID} from 'node:crypto'
import {expect,it,vi} from 'vitest'
import {createServer,type ServerResponse} from 'node:http'
import {execFileSync} from 'node:child_process'
import {claudeBin} from '../src/main/env'
import {ClaudeProcess} from '../src/main/claudeProcess'

it.skipIf(process.env.APEX_TEST_LOCAL_TASK_CONTROL!=='1')('checks the pinned native stop_task control without touching a real task or generating a turn',async()=>{
  const bin=await claudeBin();if(!bin)throw Error('Official CLI unavailable')
  const dir=mkdtempSync(join(tmpdir(),'apex-task-control-'))
  const proc=new ClaudeProcess({bin,cwd:dir,env:{PATH:process.env.PATH,HOME:dir,CLAUDE_CONFIG_DIR:join(dir,'profile'),ANTHROPIC_BASE_URL:'http://127.0.0.1:9',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1'},apiKey:'ak_fixture_no_provider_request_0000',sessionId:randomUUID(),resume:false,noPersist:true,mode:'plan',settings:{disableAllHooks:true,fastMode:false}})
  try{
    proc.start();await proc.request('initialize',{},20000)
    let response:Record<string,unknown>|undefined,error=''
    try{response=await proc.request('stop_task',{task_id:'fixture_nonexistent_task'},5000)}catch(cause){error=cause instanceof Error?cause.message:String(cause)}
    console.log(JSON.stringify({control:'stop_task',response,error,modelTurns:0,realTaskTouched:false}))
    expect(error).toBe('');expect(response).toEqual({})
  }finally{await proc.stop(500);rmSync(dir,{recursive:true,force:true})}
},35000)

it.skipIf(process.env.APEX_TEST_LOCAL_TASK_CONTROL!=='1')('cancels a real owned native background Bash task against a synthetic loopback API',async()=>{
  const bin=await claudeBin();if(!bin)throw Error('Official CLI unavailable')
  const dir=mkdtempSync(join(tmpdir(),'apex-owned-task-')),pidFile=join(dir,'owned-pid'),marker=`apex-cancel-fixture-${randomUUID()}`,events:any[]=[]
  let requests=0,proc:ClaudeProcess|undefined,pid:number|undefined
  const stream=(res:ServerResponse,block:any)=>{
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    const send=(event:string,data:any)=>res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    send('message_start',{type:'message_start',message:{id:`msg_${randomUUID()}`,type:'message',role:'assistant',model:'fixture',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}})
    send('content_block_start',{type:'content_block_start',index:0,content_block:block.type==='tool_use'?{...block,input:{}}:{type:'text',text:''}})
    send('content_block_delta',{type:'content_block_delta',index:0,delta:block.type==='tool_use'?{type:'input_json_delta',partial_json:JSON.stringify(block.input)}:{type:'text_delta',text:block.text}})
    send('content_block_stop',{type:'content_block_stop',index:0})
    send('message_delta',{type:'message_delta',delta:{stop_reason:block.type==='tool_use'?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:10}})
    send('message_stop',{type:'message_stop'});res.end()
  }
  const server=createServer(async(req,res)=>{
    for await(const _ of req){/* Consume this synthetic request. No real provider is contacted. */}
    if(req.url?.includes('count_tokens')){res.end(JSON.stringify({input_tokens:10}));return}
    if(!req.url?.startsWith('/v1/messages')){res.writeHead(404);res.end('{}');return}
    requests++
    stream(res,requests===1?{type:'tool_use',id:'owned_bash',name:'Bash',input:{command:`'${process.execPath}' -e 'process.title=${JSON.stringify(marker)};require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setTimeout(()=>{},120000)'`,description:'Start the isolated cancellation fixture',run_in_background:true}}:{type:'text',text:'Fixture foreground finished.'})
  })
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  const address=server.address();if(!address || typeof address==='string')throw Error('Loopback unavailable')
  const alive=()=>{try{if(!pid)return false;process.kill(pid,0);return true}catch{return false}}
  try{
    proc=new ClaudeProcess({bin,cwd:dir,env:{PATH:process.env.PATH,HOME:dir,CLAUDE_CONFIG_DIR:join(dir,'config'),ANTHROPIC_BASE_URL:`http://127.0.0.1:${address.port}`,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1'},apiKey:'ak_fixture_no_real_provider_000000',sessionId:randomUUID(),resume:false,noPersist:true,mode:'bypassPermissions',settings:{disableAllHooks:true,fastMode:false}})
    proc.on('message',event=>events.push(event));proc.start();await proc.request('initialize',{},20000)
    proc.sendUser('Start the isolated fixture task, then finish the foreground.',randomUUID())
    await vi.waitFor(()=>{expect(existsSync(pidFile)).toBe(true);expect(events.some(event=>event.type==='result')).toBe(true)},{timeout:30000,interval:50})
    pid=Number(readFileSync(pidFile,'utf8'));expect(alive()).toBe(true)
    const started=events.find(event=>event.type==='system' && event.subtype==='task_started')
    const tool=events.find(event=>event.type==='user' && event.tool_use_result?.backgroundTaskId)
    const taskId=started?.task_id ?? tool?.tool_use_result?.backgroundTaskId
    if(!taskId)throw Error(`No native task ID: ${JSON.stringify(events.filter(event=>event.type==='system' || event.type==='user')).slice(-6000)}`)
    await Promise.all([proc.request('interrupt',{},5000),proc.request('stop_task',{task_id:taskId},5000)])
    await vi.waitFor(()=>expect(alive()).toBe(false),{timeout:8000,interval:50})
    console.log(JSON.stringify({nativeBackgroundTaskStopped:true,loopbackRequests:requests,realProviderRequests:0,otherTasksTouched:false,terminalNotification:events.some(event=>event.type==='system' && event.subtype==='task_notification' && event.task_id===taskId)}))
  }finally{
    await proc?.stop(500)
    if(!pid && existsSync(pidFile))pid=Number(readFileSync(pidFile,'utf8'))
    if(pid && Number.isSafeInteger(pid) && alive()){
      const command=execFileSync('/bin/ps',['-p',String(pid),'-o','command='],{encoding:'utf8'})
      if(command.includes(marker))process.kill(pid,'SIGTERM')
    }
    server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(dir,{recursive:true,force:true})
  }
},65000)
