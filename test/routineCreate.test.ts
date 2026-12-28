import {describe,expect,it,vi} from 'vitest'
import {Recurrences} from '../src/main/recurrences'
import {NativeMcp,NativeMcpError,remoteTriggerData} from '../src/main/nativeMcp'
import {routineCron,routineRepositories,validateRoutine,type RoutineCreateInput} from '../src/shared/routines'
import {routineConnectorUuid} from '../src/main/routineData'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const input:RoutineCreateInput={requestId:'12345678-1234-4234-8234-123456789abc',accountId:'work',name:'Daily triage',prompt:'Read the new issues and summarize them.',frequency:'daily',time:'09:00',weekday:1,timezone:'UTC',repositories:'example-org/web-app',environmentId:'env_work',model:'claude-opus-5-5',connectorIds:['11111111-1111-4111-8111-111111111111'],enabled:true}
function setup(invoke?: (account:any,action:any,body?:any)=>Promise<any>) {
  const account={id:'work',orgId:'org-work',email:'w@example.com',configDir:'/profile-work',cloudEnvId:'env_work',loggedIn:true}
  let auth:any={...account}
  const calls:any[]=[]
  const service=new Recurrences({get:(id:string)=>id==='work'?account:undefined,authStatus:async()=>auth} as any,{
    options:async()=>({environmentId:'env_work',connectors:[{id:input.connectorIds[0],name:'Notion',serverName:'Notion',url:'https://mcp.notion.com/mcp'}]}),
    invoke:async(a,action,body)=>{calls.push({account:a,action,body});return invoke?invoke(a,action,body):{status:201,value:{id:'trig_created',name:body?.name,enabled:body?.enabled,cron_expression:body?.cron_expression,next_run_at:'2026-10-17T09:00:00Z'}}}
  })
  return {account,calls,service,setAuth:(value:any)=>{auth=value}}
}

describe('Routine schedules',()=>{
  it('converts native versioned connector IDs to API UUIDs',()=>{
    expect(routineConnectorUuid('mcpsrv_012')).toBe('00000000-0000-0000-0000-000000000001')
    expect(routineConnectorUuid('mcpsrv_01z')).toBe('00000000-0000-0000-0000-000000000039')
    expect(routineConnectorUuid(input.connectorIds[0])).toBe(input.connectorIds[0])
    for(const id of ['mcpsrv_010','mcpsrv_01O','mcpsrv_01'+ 'z'.repeat(60),'unknown',null]) expect(routineConnectorUuid(id)).toBeUndefined()
  })
  it('converts the current local schedule to fixed UTC cron, including date rollover',()=>{
    const now=new Date('2026-10-16T12:00:00Z')
    expect(routineCron({...input,timezone:'America/New_York'},now)).toBe('0 13 * * *')
    expect(routineCron({...input,frequency:'weekdays',time:'01:15',timezone:'Asia/Tokyo'},now)).toBe('15 16 * * 0,1,2,3,4')
    expect(routineCron({...input,frequency:'weekly',weekday:5,time:'23:30',timezone:'America/New_York'},now)).toBe('30 3 * * 6')
    expect(routineCron({...input,frequency:'hourly',time:'09:07',timezone:'Asia/Kolkata'},now)).toBe('37 * * * *')
    expect(routineCron({...input,timezone:'America/New_York'},new Date('2026-01-16T12:00:00Z'))).toBe('0 14 * * *')
  })
  it('rejects invalid schedules and repository URLs rather than passing arbitrary sources',()=>{
    expect(routineRepositories('example-org/web-app, https://github.com/example-org/automation.git')).toEqual(['https://github.com/example-org/web-app','https://github.com/example-org/automation'])
    for(const repositories of ['https://user:token@github.com/a/b','file:///secret','gitlab.com/a/b','org/..']) expect(()=>routineRepositories(repositories)).toThrow()
    for(const patch of [{time:'24:00'},{timezone:'Unknown/Zone'},{weekday:7},{frequency:'every-minute'},{environmentId:'env_../bad'},{requestId:'not-a-uuid'}]) expect(()=>validateRoutine({...input,...patch} as any)).toThrow()
  })
})

describe('Account-bound routine creation',()=>{
  it('submits the canonical provider body only to the selected account',async()=>{
    const t=setup(),response=await t.service.create(input)
    expect(response.created).toBe(true)
    expect(t.calls).toHaveLength(1)
    const call=t.calls[0]
    expect(call.account.id).toBe('work')
    expect(call.action).toBe('create')
    expect(call.body.job_config.ccr.environment_id).toBe('env_work')
    expect(call.body.job_config.ccr.session_context.sources).toEqual([{git_repository:{url:'https://github.com/example-org/web-app'}}])
    expect(call.body.job_config.ccr.events[0].data).toMatchObject({uuid:input.requestId,type:'user',message:{role:'user',content:input.prompt}})
    expect(call.body.mcp_connections).toEqual([{connector_uuid:input.connectorIds[0],name:'Notion',url:'https://mcp.notion.com/mcp'}])
  })
  it('coalesces duplicate submissions and binds the request ID to its configuration',async()=>{
    const t=setup()
    const [a,b]=await Promise.all([t.service.create(input),t.service.create({...input})])
    expect(a).toEqual(b)
    expect(t.calls).toHaveLength(1)
    await expect(t.service.create({...input,name:'Other routine'})).rejects.toThrow('autre configuration')
  })
  it('rejects identity changes and cross-account connector IDs before creating',async()=>{
    const t=setup()
    t.setAuth({...t.account,orgId:'different-org'})
    await expect(t.service.create(input)).rejects.toThrow('identité')
    expect(t.calls).toEqual([])
    const clean=setup()
    await expect(clean.service.create({...input,connectorIds:['foreign-connector']})).rejects.toThrow('connecteur')
    expect(clean.calls).toEqual([])
  })
  it('does not retry a creation with a lost response',async()=>{
    const t=setup(async()=>{throw new NativeMcpError('Lost response',true)})
    expect(await t.service.create(input)).toMatchObject({created:false,uncertain:true})
    expect(await t.service.create(input)).toMatchObject({created:false,uncertain:true})
    expect(t.calls).toHaveLength(1)
  })
  it('distinguishes explicit rejection from an unconfirmed server outcome',async()=>{
    const rejected=setup(async()=>({status:400,value:{error:'invalid'}}))
    await expect(rejected.service.create(input)).rejects.toThrow('HTTP 400')
    const unknown=setup(async()=>({status:500,value:{}}))
    expect(await unknown.service.create(input)).toMatchObject({created:false,uncertain:true})
  })
  it('parses the official MCP wrapper without interpreting its private contents',()=>{
    expect(remoteTriggerData({content:[{type:'text',text:JSON.stringify({status:200,json:JSON.stringify({data:[]})})}]})).toEqual({status:200,value:{data:[]}})
    expect(()=>remoteTriggerData({isError:true})).toThrow(NativeMcpError)
  })
  it('enforces the 8 MiB UTF-8 byte cap and checks stdin.writable on server requests in NativeMcp',async()=>{
    // Cold state: requesting before start rejects cleanly as not dispatched.
    const cold=new NativeMcp()
    await expect(cold.request('tools/call',{})).rejects.toMatchObject({dispatched:false})

    // Fake CLI speaking JSON-RPC: answers initialize, then emits a 9 MB UTF-8 (3M char) unterminated line on tools/call.
    const dir=mkdtempSync(join(tmpdir(),'apex-native-mcp-'))
    const script=join(dir,'fake-mcp.mjs')
    writeFileSync(script,`
      let buf=''
      process.stdin.setEncoding('utf8')
      process.stdin.on('data',c=>{
        buf+=c
        let i
        while((i=buf.indexOf('\\n'))>=0){
          const line=buf.slice(0,i);buf=buf.slice(i+1)
          const msg=JSON.parse(line)
          if(msg.method==='initialize'){
            process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:'2024-11-05'}})+'\\n')
          }else if(msg.method==='tools/call' && msg.params?.name==='overflow'){
            process.stdout.write('€'.repeat(3_000_000))
          }else if(msg.method==='tools/call' && msg.params?.name==='server-req'){
            process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:99,method:'server/ping'})+'\\n')
            setTimeout(()=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{ok:true}})+'\\n'),50)
          }
        }
      })
    `)
    const wrapper=join(dir,'fake-cli')
    writeFileSync(wrapper,`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)}\n`,{mode:0o755})
    const client=new NativeMcp()
    try{
      await client.start(wrapper,dir,process.env)
      // Must fail promptly on 9 MB UTF-8 line (not wait for the 5s timeout).
      await expect(client.request('tools/call',{name:'overflow'},4000)).rejects.toThrow('interrompue')
    }finally{client.close()}

    // Incoming server request when stdin is no longer writable must not call stdin.write.
    const client2=new NativeMcp()
    try{
      await client2.start(wrapper,dir,process.env)
      const child=(client2 as any).child
      const writeSpy=vi.spyOn(child.stdin,'write')
      const req=client2.request('tools/call',{name:'server-req'},3000)
      Object.defineProperty(child.stdin,'writable',{value:false,configurable:true})
      await req
      expect(writeSpy.mock.calls.some(([arg])=>String(arg).includes('Client request not supported'))).toBe(false)
    }finally{client2.close();rmSync(dir,{recursive:true,force:true})}
  })
})
