import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { localRoutineDefinitions, normalizeRoutines, parseRoutineResponse } from '../src/main/routineData'
import { Recurrences } from '../src/main/recurrences'

describe('Native recurrence metadata', () => {
  const payload = { data: [{ id: 'trig_one', name: 'Hourly triage', enabled: false, cron_expression: '11 * * * *', last_fired_at: '2026-10-15T12:11:00Z', job_config: { prompt: 'PRIVATE PROMPT' }, mcp_connections: ['PRIVATE CONNECTION'], api_token_hint: 'PRIVATE HINT' }] }
  it('returns real schedule state and account ownership without copying private provider payloads', () => {
    const tasks = normalizeRoutines(payload, 'acme')
    expect(tasks[0]).toMatchObject({ id: 'trig_one', name: 'Hourly triage', accountId: 'acme', source: 'cloud', enabled: false, cron: '11 * * * *' })
    expect(JSON.stringify(tasks)).not.toContain('PRIVATE')
    expect(normalizeRoutines({ data: [] }, 'acme')).toEqual([])
    expect(() => normalizeRoutines({ error: 'not authorized' }, 'acme')).toThrow()
  })
  it('reads the official CLI spill wrapper only within its private tool-results subtree', () => {
    const root = mkdtempSync(join(tmpdir(), 'apex-routine-response-'))
    mkdirSync(join(root, 'session', 'tool-results'), { recursive: true })
    const file = join(root, 'session', 'tool-results', 'result.txt')
    writeFileSync(file, JSON.stringify([{ type: 'text', text: `HTTP 200\n${JSON.stringify(payload)}` }]))
    expect(parseRoutineResponse(`<persisted-output>\nFull output saved to: ${file}\n</persisted-output>`, root, 'j')[0].accountId).toBe('j')
    const outside = join(root, 'outside.json')
    writeFileSync(outside, JSON.stringify(payload))
    expect(() => parseRoutineResponse(`<persisted-output>\nFull output saved to: ${outside}\n</persisted-output>`, root, 'j')).toThrow('Chemin')
    expect(() => parseRoutineResponse(JSON.stringify({ error: `Full output saved to: ${file}` }), root, 'j')).toThrow()
  })
  it('does not interpret a local definition or its title as an active schedule', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apex-routine-definition-'))
    mkdirSync(join(root, 'triage'))
    writeFileSync(join(root, 'triage', 'SKILL.md'), '---\nname: triage\ndescription: Hourly triage\n---\nThis body must not be executed or displayed.')
    const tasks = await localRoutineDefinitions(root)
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({ name: 'triage', enabled: null, source: 'local', description: 'Hourly triage' })
    expect(tasks[0].cron).toBeUndefined()
    expect(JSON.stringify(tasks)).not.toContain('executed')
  })
  it('keeps list requests read-only even when provider data contains instructions', async () => {
    const account={id:'acme',orgId:'org-acme',email:'n@example.com',configDir:'/profile-acme',loggedIn:true}
    const calls: unknown[]=[]
    const service=new Recurrences({get:()=>account,authStatus:async()=>({...account})} as any,{invoke:async(_account,action,body)=>{calls.push({action,body});return {status:200,value:payload}}})
    const result=await service.cloud('acme')
    expect(calls).toEqual([{action:'list',body:undefined}])
    expect(JSON.stringify(result)).not.toContain('PRIVATE')
  })
  it('does not let an older in-flight list overwrite an explicit refresh', async () => {
    const account={id:'acme',orgId:'org-acme',email:'n@example.com',configDir:'/profile-acme',loggedIn:true}
    let finishOld!: (value:any)=>void, started!: ()=>void, calls=0
    const old=new Promise<any>((resolve)=>{finishOld=resolve})
    const ready=new Promise<void>((resolve)=>{started=resolve})
    const service=new Recurrences({get:()=>account,authStatus:async()=>({...account})} as any,{invoke:async()=>{
      calls++
      if(calls===1){started();return old}
      return {status:200,value:{data:[{id:'fresh',name:'Fresh schedule',enabled:true,cron_expression:'0 9 * * *'}]}}
    }})
    const first=service.cloud('acme')
    await ready
    expect((await service.cloud('acme',true)).tasks[0].id).toBe('fresh')
    finishOld({status:200,value:{data:[{id:'old',name:'Old schedule',enabled:false}]}})
    await first
    expect((await service.cloud('acme')).tasks[0].id).toBe('fresh')
    expect(calls).toBe(2)
  })
  it('rejects late lists and connector options after a same-organization account change',async()=>{
    let account={id:'acme',orgId:'org-acme',email:'old@example.com',configDir:'/profile-acme',loggedIn:true}
    let finish!:(value:any)=>void
    const waiting=new Promise<any>(resolve=>{finish=resolve})
    const service=new Recurrences({get:()=>account,authStatus:async()=>({...account})} as any,{invoke:async()=>waiting,options:async()=>waiting})
    const list=service.cloud('acme'),options=service.options('acme')
    await Promise.resolve();await Promise.resolve()
    account={...account,email:'new@example.com'}
    finish({status:200,value:payload,environmentId:'env_old',connectors:[]})
    await expect(list).rejects.toThrow('compte a changé')
    await expect(options).rejects.toThrow('compte a changé')
    service.dispose()
  })
})
