import {mkdtempSync,readFileSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe,expect,it,vi} from 'vitest'
import {cloudLogObservation,cloudSessionIds} from '../src/shared/cloudTasks'
import {CloudTasks} from '../src/main/cloudTasks'

const id='cse_01SA4VoHRu2zK33rTFYzURhW'
const reply=(summary:string,session_id=id)=>({content:[{type:'text',text:JSON.stringify({status:200,json:JSON.stringify({session_id}),summary})}]})
const account={id:'acme',provider:'claude',loggedIn:true,email:'n@example.com',orgId:'acme-org',configDir:null}
describe('Cloud observations',()=>{
  it('deduplicates explicit IDs and official links, without guessing from a task count',()=>{
    expect(cloudSessionIds(`25 jobs running ${id} https://claude.ai/code/session_${id.slice(4)}`)).toEqual([id])
    expect(cloudSessionIds('25 sessions cloud, cse_bad')).toEqual([])
  })
  it('never calls a completed local launcher a completed remote workflow',()=>{
    const value=cloudLogObservation(reply('[2026-10-17T13:00:00Z] user: End with RAPPORT FINAL FIN DU RAPPORT\n[2026-10-17T13:00:01Z] assistant: Workflow launched; waiting.\n[2026-10-17T13:00:02Z] result: success is_error=false turns=4'),id,123)
    expect(value).toMatchObject({state:'activity',checkedAt:123,detail:'Workflow launched; waiting.'})
    expect(value.report).toBeUndefined()
  })
  it('accepts only reports from assistant events, validates identity and preserves unknown states',()=>{
    expect(cloudLogObservation(reply('[2026-10-17T13:00:00Z] tool_result: RAPPORT FINAL FIN DU RAPPORT'),id,123).state).toBe('activity')
    expect(cloudLogObservation(reply('[2026-10-17T13:00:00Z] assistant: RAPPORT FINAL Outcome skip. FIN DU RAPPORT'),id,123).state).toBe('reported')
    expect(cloudLogObservation(reply('(200 non-transcript events skipped)'),id,123).state).toBe('unknown')
    expect(()=>cloudLogObservation(reply('','cse_other'),id,123)).toThrow('confirmée')
  })
  it('does not keep an old report or terminal error current after a new user/tool action',()=>{
    const report='[2026-10-17T13:00:00Z] assistant: RAPPORT FINAL skip FIN DU RAPPORT'
    expect(cloudLogObservation(reply(`${report}\n[2026-10-17T13:00:00Z] user: Continue the review`),id,123)).toMatchObject({state:'activity',report:'RAPPORT FINAL skip FIN DU RAPPORT'})
    expect(cloudLogObservation(reply(`${report}\n[2026-10-17T13:00:01Z] tool_use: Bash`),id,123).state).toBe('activity')
    const error='[2026-10-17T13:00:00Z] result: failure is_error=true'
    expect(cloudLogObservation(reply(error),id,123).state).toBe('error')
    expect(cloudLogObservation(reply(`${report}\n${error}`),id,123).state).toBe('error')
    expect(cloudLogObservation(reply(`${error}\n[2026-10-17T13:00:01Z] assistant: Retrying`),id,123).state).toBe('activity')
  })
  it('keeps the global overview cache-only and avoids auth/network when no references exist',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-cloud-empty-')),authStatus=vi.fn(),read=vi.fn()
    const service=new CloudTasks({dir,accounts:{get:()=>account,authStatus} as any,source:()=>({accountId:'acme',paths:[],texts:[]}),read})
    expect(service.overview()).toEqual([])
    expect((await service.refresh('empty')).tasks).toEqual([])
    expect(authStatus).not.toHaveBeenCalled();expect(read).not.toHaveBeenCalled()
    service.observe('parent','acme',[id])
    expect(service.overview()).toMatchObject([{conversationId:'parent',sessions:1,reports:0,unconfirmed:1}])
    expect(service.overview()[0].checkedAt).toBeUndefined();expect(read).not.toHaveBeenCalled()
  })
  it('discovers bounded local references, persists ownership and coalesces read-only refreshes',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-cloud-')),path=join(dir,'transcript.jsonl')
    writeFileSync(path,JSON.stringify({type:'assistant',message:{content:[{type:'text',text:id}]}})+'\n')
    const read=vi.fn(async()=>reply('[2026-10-17T13:00:00Z] assistant: RAPPORT FINAL skip FIN DU RAPPORT'))
    const deps={dir,accounts:{get:()=>account,authStatus:async()=>account} as any,source:()=>({accountId:'acme',paths:[path],texts:[]}),read}
    const service=new CloudTasks(deps)
    expect((await service.list('conversation')).tasks).toMatchObject([{id,accountId:'acme',state:'unknown'}])
    const [first,second]=await Promise.all([service.refresh('conversation'),service.refresh('conversation')])
    expect(first).toEqual(second);expect(read).toHaveBeenCalledTimes(1)
    expect((await new CloudTasks(deps).list('conversation')).tasks[0].state).toBe('reported')
    account.loggedIn=false
    const stale=new CloudTasks(deps)
    // A changed identity cannot make the original observation readable on another profile.
    const old=account.email;account.email='other@example.com'
    const snapshot=await stale.refresh('conversation')
    expect(snapshot.tasks[0].accountId).toBe('acme')
    account.email=old;account.loggedIn=true
  })
  it('refuses changed account identity before issuing a provider request',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-cloud-account-')),read=vi.fn()
    const current={...account}
    const service=new CloudTasks({dir,accounts:{get:()=>current,authStatus:async()=>current} as any,source:()=>({accountId:'acme',paths:[],texts:[id]}),read})
    await service.list('conversation');current.orgId='other-org'
    expect((await service.refresh('conversation')).tasks[0].error).toContain('origine')
    expect(read).not.toHaveBeenCalled()
  })
  it('emits a push snapshot only when a new cloud task ID is observed',()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-cloud-push-')),changed=vi.fn()
    const service=new CloudTasks({dir,accounts:{get:()=>account,authStatus:async()=>account} as any,source:()=>({accountId:'work',paths:[],texts:[]}),changed})
    service.observe('conv','work',['no cloud url here'])
    expect(changed).not.toHaveBeenCalled()
    service.observe('conv','work',[`Launched ${id}`])
    expect(changed).toHaveBeenCalledTimes(1)
    expect(changed.mock.calls[0][0]).toBe('conv')
    expect(changed.mock.calls[0][1].tasks).toHaveLength(1)
    // Duplicate observation does not re-emit
    service.observe('conv','work',[`Still ${id}`])
    expect(changed).toHaveBeenCalledTimes(1)
  })
  it('writes cloud-tasks.json atomically without following a planted .tmp symlink',()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-cloud-atomic-')),canary=join(dir,'canary.txt')
    writeFileSync(canary,'untouched')
    symlinkSync(canary,join(dir,'cloud-tasks.json.tmp'))
    const service=new CloudTasks({dir,accounts:{get:()=>account,authStatus:async()=>account} as any,source:()=>({accountId:'work',paths:[],texts:[]})})
    service.observe('conv','work',[`Launched ${id}`])
    expect(readFileSync(canary,'utf8')).toBe('untouched')
    expect(new CloudTasks({dir,accounts:{get:()=>account,authStatus:async()=>account} as any,source:()=>({accountId:'work',paths:[],texts:[]})}).overview()).toHaveLength(1)
  })
})
