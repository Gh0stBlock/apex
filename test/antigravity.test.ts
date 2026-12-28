import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { antigravityWorkflow } from '../src/main/antigravityWorkflow'
import { accountModel } from '../src/shared/accountModels'
import { Antigravity, antigravityWorkspace } from '../src/main/antigravity'
import type { AcpConnection, AcpHandlers } from '../src/main/antigravityRpc'
import { AcpError, antigravityArgs, geminiUsage } from '../src/main/antigravityRpc'
import { analyzeAntigravityBackground, antigravityTranscriptPaths, findForegroundBoundaryStep, parseTranscriptLines, reactivePatchesFromTranscript, transcriptReader, type TranscriptReader, type TranscriptStep } from '../src/main/antigravityTranscript'
import { conversationTurns } from '../src/shared/process'
import { Engines } from '../src/main/engines'
import { Orchestration } from '../src/main/orchestration'
import { InterruptedWork } from '../src/main/recovery'
import { RESUME_INTERRUPTED_PROMPT } from '../src/shared/recovery'
import { ConversationMailbox, HeldMail } from '../src/main/conversationMailbox'
import { ConversationJournal } from '../src/main/journal'
import { Store } from '../src/main/store'
import { ANTIGRAVITY_ACCOUNT_ID } from '../src/shared/antigravity'
import type { NewSessionInput, PermissionMode, RelaisEvent } from '../src/shared/types'

const dirs: string[] = []
const activeStores: Store[] = []
const activeProviders: Antigravity[] = []
afterEach(async () => {
  while (activeProviders.length) await activeProviders.pop()!.shutdown().catch(() => undefined)
  while (activeStores.length) activeStores.pop()!.flush()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const configOptions = [
  { id: 'agent-mode', category: 'mode', currentValue: 'default', options: [{value:'default',name:'Default'}, {value:'accept-edits',name:'Accept edits'}, {value:'plan',name:'Plan'}] },
  { id: 'gemini-model', category: 'model', currentValue: 'gemini-flash', options: [
    { value: 'gemini-flash', name: 'Gemini Flash' }, { name: 'Pro', options: [{ value: 'gemini-pro', name: 'Gemini Pro' }] },
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
    { value: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
    { value: 'other-model', name: 'Other' }
  ] },
  { id: 'thought_level', currentValue: 'medium', options: [{value:'medium',name:'Medium'},{value:'high',name:'High'}] }
]

function fixture(extra: Partial<Pick<ConstructorParameters<typeof Antigravity>[0], 'projectContext' | 'notify' | 'workspaceConfig' | 'availabilityOf' | 'releaseTools' | 'profileDir' | 'idleStopMs' | 'staleBackgroundStopMs' | 'pollMs' | 'reactiveFileStallMs' | 'reactiveToolStallMs' | 'modelsRefreshMs' | 'modelsRetryMs' | 'connectionLost' | 'identity' | 'forget'>> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'apex-acp-test-')); dirs.push(root)
  const store = new Store(root), journal = new ConversationJournal(join(root, 'journal'))
  activeStores.push(store)
  const events: RelaisEvent[] = [], requests: [string, any][] = [], notifications: [string, any][] = []
  let handlers: AcpHandlers = {}, closes = 0
  const signedIn = new Set<string>()
  const replies: { resolve: (value: object) => void; reject: (reason: Error) => void }[] = []
  const readUsage = vi.fn(async () => ({ status: 'observed', updatedAt: Date.now(), fiveHour: { utilization: 0.1, resetsAt: Date.now()/1000+400 } }))
  const confirmHooks = vi.fn(async () => false)
  const connect = vi.fn(async (_cwd: string, callbacks: AcpHandlers, _mode: PermissionMode | undefined, accountId: string): Promise<AcpConnection> => {
    handlers = callbacks
    return {
      async request<T>(method: string, params: object) {
        requests.push([method, params])
        if (method === 'initialize') return {
          protocolVersion:1, authMethods:[{id:'gemini-api-key'},{id:'oauth-personal'}],
          agentCapabilities:{auth:{logout:{}},sessionCapabilities:{resume:{},close:{}},promptCapabilities:{image:true,embeddedContext:true}}
        } as T
        if (method === 'authenticate') { signedIn.add(accountId); return {} as T }
        if (method === 'session/new' || method === 'session/resume') {
          if (!signedIn.has(accountId)) throw new AcpError(-32000, 'Authentication required')
          return {sessionId:'native-1',configOptions,_meta:{antigravity:{tier:{name:'Google AI Ultra'}}}} as T
        }
        if (method === 'session/prompt') return new Promise<T>((resolve,reject) => { replies.push({ resolve: value => resolve(value as T), reject }) })
        if (method === 'logout') signedIn.delete(accountId)
        return {} as T
      },
      notify(method, params) { notifications.push([method, params]); replies.forEach(reply => reply.resolve({stopReason:'cancelled'})) },
      close() { closes++; callbacks.close?.() }
    }
  })
  const mailbox=new ConversationMailbox(new ConversationJournal(join(root,'mailbox')),journal)
  const deps = { ...extra, store, journal, mailbox, connect, confirmHooks, readUsage, version:'0.5.70', emit:(event:RelaisEvent)=>events.push(event), changed:()=>{},accountsChanged:()=>{} }
  const provider = new Antigravity(deps)
  activeProviders.push(provider)
  const account = provider.add({label:'Antigravity',letter:'G',color:'#4285F4'})
  const input: NewSessionInput = {accountId:account.id,cwd:root,model:'gemini-pro',permissionMode:'default',effort:'high'}
  const update = (update: object) => handlers.update?.({sessionId:'native-1',update})
  const permission = (params: object) => handlers.permission?.({sessionId:'native-1',...params})
  const triggerClose = () => handlers.close?.()
  async function finish(id: string) {
    replies.at(-1)?.resolve({stopReason:'end_turn'})
    await vi.waitFor(()=>expect(provider.summary(id)?.status).toBe('idle'))
  }
  return { replies, readUsage, root, provider, mailbox, account, input, store, journal, deps, confirmHooks, events, requests, notifications, update, permission, triggerClose, get closes() { return closes }, finish }
}

describe('Google Antigravity ACP', () => {
  it('uses the workspace workflow on send, steer and resume and keeps only the request in visible history',async()=>{
    const f=fixture()
    const dir=join(f.root,'.claude','skills','spec')
    mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'SKILL.md'),'WORKSPACE SPEC STEPS')
    await f.provider.login(f.account.id)
    const id=await f.provider.startSession(f.input,'/spec a new feature',[],[])
    await f.provider.send(id,'/spec revise the tests',[],[])
    for (const reply of f.replies) reply.resolve({stopReason:'end_turn'})
    await vi.waitFor(()=>expect(f.provider.summary(id)?.status).toBe('idle'))
    await f.provider.send(id,'/spec revisit',[],[])
    const prompts=f.requests.filter(([method])=>method==='session/prompt')
    expect(prompts).toHaveLength(3)
    for(const [,params] of prompts)expect(params.prompt[0].text).toContain('WORKSPACE SPEC STEPS')
    expect(JSON.stringify(f.journal.read(id))).not.toContain('WORKSPACE SPEC STEPS')
    expect(f.journal.read(id).filter(item=>item.kind==='user').map(item=>item.engineModel)).toEqual(['gemini-pro','gemini-pro','gemini-pro'])
    await f.finish(id);f.store.flush()
  })
  it('finds an installed /update alias and scopes lookup to the working repository',()=>{
    const f=fixture(),repo=join(f.root,'repo'),nested=join(repo,'src'),home=join(f.root,'profile')
    mkdirSync(nested,{recursive:true});mkdirSync(join(repo,'.git'))
    for(const [base,name,body] of [[join(f.root,'.claude'),'audit','OUTSIDE'],[home,'upgrade','UPGRADE INSTRUCTIONS']]) {
      const dir=join(base,'skills',name);mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'SKILL.md'),body)
    }
    expect(antigravityWorkflow('/update next release',nested,home)).toContain('UPGRADE INSTRUCTIONS')
    expect(()=>antigravityWorkflow('/audit',nested,home)).toThrow('introuvable')
    expect(antigravityWorkflow('Compare /spec and /ship',nested,home)).toBeUndefined()
    expect(antigravityWorkflow('/speculation',nested,home)).toBeUndefined();f.store.flush()
  })
  it('uses Google personal OAuth, exposes only advertised Gemini models and reports the native tier', async () => {
    const f = fixture()
    await expect(f.provider.refresh(f.account.id)).rejects.toThrow('Connecte ton compte Google')
    await f.provider.login(f.account.id)
    expect(f.requests.filter(([method])=>method==='authenticate')).toEqual([['authenticate',{methodId:'oauth-personal'}]])
    expect(f.store.account(f.account.id)).toMatchObject({loggedIn:true,subscriptionType:'Google AI Ultra',defaultModel:'gemini-4-neon',defaultEffort:'high',
      models:[{value:'gemini-flash'},{value:'gemini-pro'},{value:'gemini-4-neon'},{value:'gemini-4-carbon-low'},{value:'gemini-4-carbon-high'}]})
    const advertised=f.store.account(f.account.id)!
    expect(accountModel({...advertised,defaultModel:'gemini-4-carbon-high'})).toBe('gemini-4-neon')
    expect(accountModel({...advertised,models:advertised.models!.filter(model=>!model.value.includes('neon'))})).toBe('gemini-4-carbon-high')
    f.store.patchAccount(advertised.id,{defaultModel:'gemini-4-carbon-high'})
    f.store.flush()
    expect(new Store(f.store.dir).account(advertised.id)?.defaultModel).toBe('gemini-4-neon')
    expect(f.requests.some(([method])=>method==='session/prompt')).toBe(false)
    await f.provider.logout(f.account.id)
    expect(f.store.account(f.account.id)).toMatchObject({loggedIn:false})
    f.store.flush()
  })

  it('launches only selected Google chats with native approval skipping, separate from account probes and manual sessions', async () => {
    const f = fixture()
    await f.provider.login(f.account.id)
    expect(f.deps.connect.mock.calls[0][2]).toBeUndefined()
    const id = await f.provider.startSession({...f.input, permissionMode:'bypassPermissions'}, 'Start', [], [])
    const launched = f.deps.connect.mock.calls.at(-1)![2]
    expect(launched).toBe('bypassPermissions')
    expect(antigravityArgs('/profile', launched, false)).toEqual(['acp','--gemini-dir','/profile','--process-per-session','--dangerously-skip-permissions'])
    // Connector guard on (the default): Google keeps asking so Apex can hold guarded connector actions.
    expect(antigravityArgs('/profile', launched)).toEqual(['acp','--gemini-dir','/profile','--process-per-session'])
    expect(f.provider.summary(id)).toMatchObject({permissionMode:'bypassPermissions',pendingConfiguration:false})
    await f.provider.update(id,{permissionMode:'default'})
    expect(f.provider.summary(id)?.pendingConfiguration).toBe(true)
    const next = f.provider.send(id,'Manual follow-up',[],[])
    await Promise.resolve()
    expect(f.replies).toHaveLength(1)
    f.replies[0].resolve({stopReason:'end_turn'})
    await next
    expect(f.deps.connect.mock.calls.at(-1)?.[2]).toBe('default')
    expect(f.requests).toContainEqual(['session/resume',{sessionId:'native-1',cwd:f.root,mcpServers:[]}])
    expect(antigravityArgs('/profile','default')).toEqual(['acp','--gemini-dir','/profile','--process-per-session'])
    expect(antigravityArgs('/profile')).toEqual(['acp','--gemini-dir','/profile'])
    expect(f.provider.summary(id)?.pendingConfiguration).toBe(false)
    await f.finish(id)
    f.store.flush()
  })

  it('automatically resolves native file requests when No approvals is selected from launch or in Plan', async () => {
    const f = fixture()
    await f.provider.login(f.account.id)
    const file = {toolCall:{title:'Read file',rawInput:{Path:'/fixture/brief.md'}},options:[
      {optionId:'allow',name:'Allow',kind:'allow_once'},{optionId:'deny',name:'Deny',kind:'reject_once'}]}
    for (const permissionMode of ['bypassPermissions','plan'] as const) {
      const id = await f.provider.startSession({...f.input,permissionMode},'Read the brief',[],[])
      const permission = f.permission(file)
      if (permissionMode==='plan') {
        expect(f.provider.hasPendingRequests(id)).toBe(true)
        await f.provider.update(id,{permissionMode:'bypassPermissions'})
      }
      await expect(permission).resolves.toEqual({outcome:{outcome:'selected',optionId:'allow'}})
      expect((await f.provider.snapshot(id)).pending).toEqual([])
      await f.finish(id)
    }
    f.store.flush()
  })

  it('never auto-approves guarded connector actions in bypass mode, on launch or when switching', async () => {
    const f = fixture()
    await f.provider.login(f.account.id)
    const options = [{optionId:'allow',name:'Allow',kind:'allow_once'},{optionId:'deny',name:'Deny',kind:'reject_once'}]
    const id = await f.provider.startSession(f.input,'Mail the team',[],[])
    const guarded = f.permission({toolCall:{name:'mcp_gmail_send_message',title:'Send mail'},options})
    const plain = f.permission({toolCall:{name:'read_file',title:'Read'},options})
    expect((await f.provider.snapshot(id)).pending).toHaveLength(2)
    await f.provider.update(id,{permissionMode:'bypassPermissions'})
    await expect(plain).resolves.toEqual({outcome:{outcome:'selected',optionId:'allow'}})
    expect((await f.provider.snapshot(id)).pending).toHaveLength(1)
    expect(f.provider.summary(id)?.status).toBe('waiting')
    const later = f.permission({toolCall:{name:'mcp__claude_ai_Notion__notion-delete-pages'},options})
    expect((await f.provider.snapshot(id)).pending).toHaveLength(2)
    await f.provider.interrupt(id)
    await expect(guarded).resolves.toEqual({outcome:{outcome:'cancelled'}})
    await expect(later).resolves.toEqual({outcome:{outcome:'cancelled'}})
    f.store.flush()
  })

  it('enables or revokes in-flight approval on a manual session and uses only native one-time grants', async () => {
    const f = fixture()
    await f.provider.login(f.account.id)
    const id = await f.provider.startSession(f.input,'First',[],[])
    const options = [{optionId:'persist',name:'Always',kind:'allow_always'},{optionId:'single',name:'Once',kind:'allow_once'}]
    const request = () => f.permission({toolCall:{title:'Native tool'},options})
    const waiting = request()
    expect(f.provider.summary(id)?.status).toBe('waiting')
    await f.provider.update(id,{permissionMode:'bypassPermissions'})
    await expect(waiting).resolves.toEqual({outcome:{outcome:'selected',optionId:'single'}})
    expect(f.provider.summary(id)).toMatchObject({permissionMode:'bypassPermissions',pendingConfiguration:false,status:'running'})
    await expect(request()).resolves.toEqual({outcome:{outcome:'selected',optionId:'single'}})
    const unusual = f.permission({toolCall:{title:'Permanent rule'},options:options.slice(0,1)})
    await expect(unusual).resolves.toEqual({outcome:{outcome:'cancelled'}})
    expect(f.provider.hasPendingRequests(id)).toBe(false)
    await f.provider.update(id,{permissionMode:'default'})
    const manualAgain = request()
    expect((await f.provider.snapshot(id)).pending).toHaveLength(1)
    await f.provider.interrupt(id)
    await expect(manualAgain).resolves.toEqual({outcome:{outcome:'cancelled'}})
    f.store.flush()
  })

  it('resumes old Google chats with the selected default and handles file reads outside the workspace without a permission card', async () => {
    const f=fixture()
    await f.provider.login(f.account.id)
    const id=await f.provider.startSession(f.input,'Open the project',[],[])
    await f.finish(id)
    f.store.patchSession(id,{permissionMode:undefined,googleRecoveryTracked:undefined})
    f.store.patchPrefs({antigravityDefaultMode:'bypassPermissions'})
    const google=new Antigravity(f.deps)
    expect(google.summary(id)).toMatchObject({googleResume:'suggested',permissionMode:'bypassPermissions'})
    f.events.length=0
    await google.send(id,'Continue working',[],[])
    expect(f.deps.connect.mock.calls.at(-1)?.[2]).toBe('bypassPermissions')
    expect(f.requests).toContainEqual(['session/resume',{sessionId:'native-1',cwd:f.root,mcpServers:[]}])
    expect(google.workingIds()).toEqual([id])
    const request={toolCall:{title:'File · ../../acme/cloud-setup/README.md',rawInput:{Path:'/fixture/acme/cloud-setup/README.md'}},options:[
      {optionId:'deny',kind:'reject_once',name:'Deny'},{optionId:'yes',kind:'allow_once',name:'Allow'}]}
    await expect(f.permission(request)).resolves.toEqual({outcome:{outcome:'selected',optionId:'yes'}})
    expect(f.events.some(e=>e.type==='session' && e.event.type==='permission')).toBe(false)
    expect(google.summary(id)?.googleResume).toBe('available')
    await google.update(id,{permissionMode:'default'})
    const file=f.permission(request),other=f.permission({...request,options:[{optionId:'always',kind:'allow_always',name:'Always allow'}]})
    expect((await google.snapshot(id)).pending).toHaveLength(2)
    expect(google.workingIds()).toEqual([id])
    await google.update(id,{permissionMode:'bypassPermissions'})
    await expect(file).resolves.toEqual({outcome:{outcome:'selected',optionId:'yes'}})
    await expect(other).resolves.toEqual({outcome:{outcome:'cancelled'}})
    expect((await google.snapshot(id)).pending).toEqual([])
    await google.interrupt(id)
    expect(google.workingIds()).toEqual([])
    f.store.flush()
  })

  it.each([['acceptEdits','accept-edits'],['plan','plan']] as const)('maps %s to the native session option', async (mode, native) => {
    const f = fixture()
    await f.provider.login(f.account.id)
    const id = await f.provider.startSession({...f.input,permissionMode:mode}, 'Start', [], [])
    expect(f.requests).toContainEqual(['session/set_config_option',{sessionId:'native-1',configId:'agent-mode',value:native}])
    expect(antigravityArgs('/profile',mode)).not.toContain('--dangerously-skip-permissions')
    await f.finish(id)
    f.store.flush()
  })

  it('streams text, resolves a native permission choice and resumes the saved session from a new engine instance', async () => {
    const f = fixture()
    await f.provider.login(f.account.id)
    const id = await f.provider.startSession(f.input,'First request',[],[])
    expect(f.requests).toContainEqual(['session/set_config_option',{sessionId:'native-1',configId:'gemini-model',value:'gemini-pro'}])
    expect(f.requests).toContainEqual(['session/set_config_option',{sessionId:'native-1',configId:'thought_level',value:'high'}])
    const approval = f.permission({toolCall:{title:'Edit sample',rawInput:{path:'sample.txt'}},
      options:[{optionId:'once',name:'Allow once',kind:'allow_once'},{optionId:'no',name:'Reject',kind:'reject_once'}]})
    const request = (await f.provider.snapshot(id)).pending[0]
    expect(request).toMatchObject({provider:'antigravity',description:'Edit sample'})
    expect(()=>f.provider.respond(id,request.requestId,{behavior:'allow',updatedInput:{optionId:'invalid'}})).toThrow()
    f.provider.respond(id,request.requestId,{behavior:'allow',updatedInput:{optionId:'once'}})
    await expect(approval).resolves.toEqual({outcome:{outcome:'selected',optionId:'once'}})
    f.update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'First answer'}})
    expect((await f.provider.snapshot(id)).draft).toBe('First answer')
    await f.finish(id)
    expect(f.journal.read(id)).toMatchObject([{kind:'user',delivery:'sent'},{kind:'text',text:'First answer'}])
    const reopened = new Antigravity(f.deps)
    await reopened.send(id,'Follow-up',[],[])
    expect(f.requests).toContainEqual(['session/resume',{sessionId:'native-1',cwd:f.root,mcpServers:[]}])
    await reopened.interrupt(id)
    expect(f.notifications).toContainEqual(['session/cancel',{sessionId:'native-1'}])
    expect((await reopened.snapshot(id)).items[1]).toMatchObject({kind:'text',text:'First answer'})
    f.store.flush()
  })

  it('steers one running native session in dispatch order and waits for every response before closing', async () => {
    const f = fixture()
    await f.provider.login(f.account.id)
    const id = await f.provider.startSession(f.input, 'First', [], [])
    f.update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Working'}})
    await Promise.all([f.provider.send(id,'Second',[],[]), f.provider.send(id,'Third',[],[])])
    const prompts = f.requests.filter(([method]) => method === 'session/prompt').map(([,params]) => [params.sessionId, params.prompt[0].text])
    expect(prompts).toEqual([['native-1','First'],['native-1','Second'],['native-1','Third']])
    expect(f.journal.read(id).map(item=>'text' in item ? item.text : null)).toEqual(['First','Working','Second','Third'])
    const visible = conversationTurns((await f.provider.snapshot(id)).items, true)
    expect(visible.map(turn => [turn.user?.id, turn.active])).toEqual(
      f.journal.read(id).filter(item => item.kind === 'user').map((item, index) => [item.id, index === 2]))
    expect(visible[0].process).toContainEqual(expect.objectContaining({ text:'Working' }))
    f.replies[2].resolve({stopReason:'end_turn'})
    f.replies[0].resolve({stopReason:'end_turn'})
    await vi.waitFor(()=>expect(f.journal.read(id)[3]).toMatchObject({delivery:'sent'}))
    expect(f.provider.summary(id)?.status).toBe('running')
    expect(f.journal.read(id)[2]).toMatchObject({delivery:'unconfirmed'})
    f.update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Done'}})
    f.replies[1].resolve({stopReason:'end_turn'})
    await vi.waitFor(()=>expect(f.provider.summary(id)?.status).toBe('idle'))
    expect(f.journal.read(id)[2]).toMatchObject({delivery:'sent'})
    expect(f.journal.read(id).at(-1)).toMatchObject({kind:'text',text:'Done'})
    expect(f.events.filter(e=>e.type==='session' && e.event.type==='turn-done')).toHaveLength(1)
    f.store.flush()
  })

  it('coalesces streamed Google drafts and sends the latest one before tool items, permissions and the final answer', async () => {
    const f = fixture()
    await f.provider.login(f.account.id)
    const id = await f.provider.startSession(f.input, 'Stream', [], [])
    const start = f.events.length, chunk = (text: string) => f.update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}})
    const kinds = () => f.events.slice(start).flatMap(e => e.type === 'session' ? [e.event.type === 'draft' ? `draft:${e.event.text}:${e.event.thinking}` : e.event.type] : [])
    vi.useFakeTimers()
    try {
      // Cold state: nothing streamed yet, nothing pending.
      await vi.advanceTimersByTimeAsync(200); expect(kinds()).toEqual([])
      f.update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'Plan'}})
      // The first activity acknowledges the prompt (items) before the coalesced thinking draft.
      expect(kinds()).toEqual(['items']); await vi.advanceTimersByTimeAsync(60); expect(kinds()).toEqual(['items', 'draft:null:true'])
      for (let i = 0; i < 1000; i++) { chunk('x'); await vi.advanceTimersByTimeAsync(1) }
      await vi.advanceTimersByTimeAsync(60)
      const drafts = kinds().filter(kind => kind.startsWith('draft:'))
      expect(drafts.length).toBeGreaterThan(10); expect(drafts.length).toBeLessThanOrEqual(19); expect(drafts.at(-1)).toBe(`draft:${'x'.repeat(1000)}:false`)
      const text = 'x'.repeat(1000)
      let at = f.events.length - start; chunk('y')
      f.update({sessionUpdate:'tool_call',toolCallId:'read-1',title:'Read notes',status:'in_progress'})
      expect(kinds().slice(at)).toEqual([`draft:${text}y:false`, 'items'])
      at = f.events.length - start; chunk('z')
      const approval = f.permission({toolCall:{title:'Edit notes'},options:[{optionId:'once',name:'Allow once',kind:'allow_once'}]})
      expect(kinds().slice(at)).toEqual([`draft:${text}yz:false`, 'status', 'permission'])
      f.provider.respond(id, (await f.provider.snapshot(id)).pending[0].requestId, {behavior:'allow',updatedInput:{optionId:'once'}})
      await expect(approval).resolves.toMatchObject({outcome:{optionId:'once'}})
      at = f.events.length - start; chunk('w')
      f.replies.at(-1)!.resolve({stopReason:'end_turn'})
      await vi.advanceTimersByTimeAsync(0)
      const end = kinds().slice(at)
      expect(end.slice(0, 2)).toEqual([`draft:${text}yzw:false`, 'items']); expect(end).toContain('turn-done')
      expect(end.filter(kind => kind.startsWith('draft:'))).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(200); expect(kinds().slice(at).filter(kind => kind.startsWith('draft:'))).toHaveLength(1)
    } finally { vi.useRealTimers() }
    expect(f.journal.read(id).at(-1)).toMatchObject({kind:'text',phase:'final',text:'x'.repeat(1000)+'yzw'})
    f.store.flush()
  })

  it('orders a follow-up received during session initialization without opening a second native turn', async () => {
    const f = fixture()
    await f.provider.login(f.account.id)
    const id = '6078faff-8b92-46e6-a3e1-f2ce74948ae0'
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const original = f.deps.connect.getMockImplementation()!
    f.deps.connect.mockImplementationOnce(async (...args) => { await gate; return original(...args) })
    const first = f.provider.startSession({...f.input,id}, 'First', [], [])
    const next = f.provider.send(id, 'Next', [], [])
    release()
    await Promise.all([first, next])
    expect(f.requests.filter(([m])=>m==='session/prompt').map(([,p])=>p.prompt[0].text)).toEqual(['First','Next'])
    expect(f.deps.connect).toHaveBeenCalledTimes(2) // Login and one shared conversation.
    await f.provider.interrupt(id)
    f.store.flush()
  })

  it('preserves a pending permission during steering and never resends after an ambiguous failure', async () => {
    const f=fixture()
    await f.provider.login(f.account.id)
    const id=await f.provider.startSession(f.input,'First',[],[])
    const permission=f.permission({toolCall:{title:'Edit'},options:[{optionId:'no',name:'Reject',kind:'reject_once'}]})
    await f.provider.send(id,'Second',[],[])
    expect(f.provider.summary(id)?.status).toBe('waiting')
    f.replies[1].reject(new Error('transport closed'))
    await vi.waitFor(()=>expect(f.journal.read(id).at(-1)).toMatchObject({kind:'notice'}))
    await f.provider.interrupt(id)
    await expect(permission).resolves.toEqual({outcome:{outcome:'cancelled'}})
    expect(f.journal.read(id).filter(item=>item.kind==='user')).toMatchObject([{delivery:'sent'},{delivery:'unconfirmed'}])
    expect(f.requests.filter(([m])=>m==='session/prompt')).toHaveLength(2)
    f.store.flush()
  })

  it('reads only native Gemini quota buckets with valid live reset times, distinct from generated responses', async () => {
    const now=Date.UTC(2026,10,18), reset=new Date(now+3600_000).toISOString()
    const envelope={status:'SUCCESS',num_turns:0,command:{name:'usage',data:{groups:[
      {buckets:[{id:'3p-weekly',window:'weekly',remaining_fraction:0,reset_time:reset}]},
      {buckets:[{id:'gemini-weekly',window:'weekly',remaining_fraction:1,reset_time:reset},
        {id:'gemini-5h',window:'5h',remaining_fraction:0.25,reset_time:reset}]}
    ]}}}
    expect(geminiUsage(envelope,now)).toMatchObject({fiveHour:{utilization:0.75},sevenDay:{utilization:0}})
    expect(geminiUsage({...envelope,num_turns:1},now)).toBeUndefined()
    expect(geminiUsage(envelope,now+3600_000)).toBeUndefined()
    const f=fixture()
    await f.provider.login(f.account.id)
    expect(f.store.account(f.account.id)?.usage?.fiveHour?.utilization).toBe(0.1)
    f.readUsage.mockRejectedValueOnce(new Error('offline'))
    await Promise.all([f.provider.refreshUsage(),f.provider.refreshUsage()])
    expect(f.readUsage).toHaveBeenCalledTimes(2)
    expect(f.store.account(f.account.id)).toMatchObject({loggedIn:true, usage:{status:'unavailable'}})
    expect(f.store.account(f.account.id)?.usage?.fiveHour).toBeUndefined()
    await f.provider.logout(f.account.id)
    expect(f.store.account(f.account.id)?.usage).toBeUndefined()
    f.store.flush()
  })

  it('checks existing workspace hooks before the engine can load them', async () => {
    const f = fixture()
    await f.provider.login(f.account.id)
    const workspace = join(f.root,'with hooks')
    mkdirSync(join(workspace,'.agents'),{recursive:true})
    const hooks = join(workspace,'.agents','hooks.json')
    writeFileSync(hooks,'{}')
    const before = f.deps.connect.mock.calls.length
    await expect(f.provider.startSession({...f.input,cwd:workspace},'Do work',[],[])).rejects.toThrow('annulée')
    expect(f.confirmHooks).toHaveBeenCalledWith([expect.stringContaining('/.agents/hooks.json')])
    expect(f.deps.connect.mock.calls.length).toBe(before)
    f.store.flush()
  })

  it('scopes workspace tools and project instructions to the chat, including after reopening', async () => {
    const workspaceConfig = vi.fn(async (id: string) => antigravityWorkspace(id, { url: 'http://127.0.0.1:3412/mcp', token: 'fixture-only' }, 'Project instructions'))
    const notify = vi.fn(), releaseTools = vi.fn()
    const f = fixture({ workspaceConfig, releaseTools, notify, projectContext: () => 'Shared project detail' })
    await f.provider.login(f.account.id)
    expect(workspaceConfig).not.toHaveBeenCalled()
    const id = await f.provider.startSession({ ...f.input, projectId: 'project' }, 'Review the changes', [], [])
    const workspace = await workspaceConfig.mock.results[0].value
    expect(f.requests).toContainEqual(['session/new', { cwd: f.root, ...workspace }])
    expect(workspace._meta?.antigravity.systemPrompt.append).toContain(id)
    expect(f.requests.filter(([m]) => m === 'session/prompt').at(-1)?.[1].prompt[0].text).toContain('Shared project detail')
    f.update({sessionUpdate:'session_info_update',title:'Project changes review'})
    expect(f.provider.summary(id)?.title).toBe('Project changes review')
    f.store.patchSession(id, { title: 'My title' })
    f.update({sessionUpdate:'session_info_update',title:'Another title'})
    f.update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Review finished.'}})
    await f.finish(id)
    // Tools stay authorized while the persistent ACP worker remains alive for reactive wakeups.
    expect(releaseTools).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledWith(id,'My title', expect.stringContaining('Review finished.'), 'result')
    await f.provider.releaseSession(id)
    expect(releaseTools).toHaveBeenCalledWith(id)
    const reopened = new Antigravity(f.deps)
    await reopened.send(id,'Follow-up',[],[])
    expect(workspaceConfig.mock.calls).toEqual([[id],[id]])
    expect(f.requests).toContainEqual(['session/resume', { cwd: f.root, ...workspace, sessionId: 'native-1' }])
    const saved = JSON.stringify((await reopened.snapshot(id)).items)
    for (const hidden of ['fixture-only','Project instructions','Shared project detail']) expect(saved).not.toContain(hidden)
    await reopened.interrupt(id)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(releaseTools).toHaveBeenCalledTimes(2)
    f.store.flush()
  })

  it('honors a changed model and effort on the next message and ties usage to its own receipt', async () => {
    const f = fixture()
    await f.provider.login(f.account.id)
    const id = await f.provider.startSession(f.input, 'First', [], [])
    await f.provider.update(id, { model: 'gemini-4-carbon-high', effort: 'medium' })
    expect(f.provider.summary(id)?.pendingConfiguration).toBe(true)
    const next = f.provider.send(id, 'Second', [], [])
    expect((await f.provider.snapshot(id)).items[0]).toMatchObject({ delivery: 'queued' })
    // After a crash, a new renderer must never offer an ambiguous prompt as pending work to replay.
    expect((await new Antigravity(f.deps).snapshot(id)).items[0]).toMatchObject({ delivery: 'unconfirmed' })
    expect(f.replies.length).toBe(1)
    f.replies[0].resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 25, thoughtTokens: 10, totalTokens: 130 } })
    await next
    expect(f.requests).toContainEqual(['session/set_config_option',{ sessionId: 'native-1', configId: 'gemini-model', value: 'gemini-4-carbon-high' }])
    expect(f.provider.summary(id)).toMatchObject({ model: 'gemini-4-carbon-high', effort: 'medium', pendingConfiguration: false })
    await f.finish(id)
    const messages = f.journal.read(id).filter(item => item.kind === 'user')
    const expectedUsage = {
      input: 75, output: 30, cacheRead: 25, cacheWrite: 0, total: 130,
      byModel: { 'gemini-pro': { input: 75, output: 30, cacheRead: 25, cacheWrite: 0, total: 130 } }
    }
    expect(messages[0].tokenUsage).toEqual(expectedUsage)
    expect(messages[1].tokenUsage).toBeUndefined()
    expect(f.store.session(id).tokenUsageByPrompt?.[messages[0].id]).toEqual(expectedUsage)
    expect(f.journal.read(id)).toContainEqual(expect.objectContaining({ id: `usage:turn:${messages[0].id}`, kind: 'usage', wholeTurn: true, usage: expectedUsage }))
    const forked = await f.provider.fork(id)
    expect(f.store.session(forked).tokenUsageByPrompt?.[messages[0].id]).toEqual(expectedUsage)
    f.store.flush()
  })

  it('falls back to Antigravity transcript step tokens when ACP omits result.usage and captures reactive usage', async () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'apex-ag-usage-')); dirs.push(profileDir)
    const f = fixture({ profileDir })
    await f.provider.login(f.account.id)
    const id = await f.provider.startSession({ ...f.input, model: 'gemini-4-neon' }, 'Audit pricing', [], [])
    const paths = antigravityTranscriptPaths(profileDir, 'native-1')!
    mkdirSync(join(profileDir, 'antigravity-cli', 'brain', 'native-1', '.system_generated', 'logs'), { recursive: true })
    writeFileSync(paths.compact, [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Audit pricing' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 250, content: 'Foreground done.' })
    ].join('\n') + '\n')
    f.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Foreground done.' } })
    await f.finish(id)
    const prompt = f.journal.read(id).find(item => item.kind === 'user')!
    expect(prompt.tokenUsage).toEqual({
      input: 1000, output: 250, cacheRead: 4000, cacheWrite: 0, total: 5250, partial: true,
      byModel: { 'gemini-4-neon': { input: 1000, output: 250, cacheRead: 4000, cacheWrite: 0, total: 5250 } }
    })
    expect(f.store.session(id).tokenUsageByPrompt?.[prompt.id]).toEqual(prompt.tokenUsage)
    const reactiveSteps: TranscriptStep[] = [
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 300, cache_read_tokens: 5000, output_tokens: 120, content: 'Reactive done.' }
    ]
    const reactive = reactivePatchesFromTranscript(reactiveSteps, 1, 'native-1', 'gemini-4-neon', () => undefined, [])
    expect(reactive.patches).toContainEqual({
      id: 'usage:ag:native-1:2', kind: 'usage',
      usage: { input: 300, output: 120, cacheRead: 5000, cacheWrite: 0, total: 5420, partial: true, byModel: { 'gemini-4-neon': { input: 300, output: 120, cacheRead: 5000, cacheWrite: 0, total: 5420 } } }
    })
    f.store.flush()
  })

  it('passes correspondence inside an active tool result and does not repeat it on the next human turn', async () => {
    const f=fixture()
    await f.provider.login(f.account.id)
    const id=await f.provider.startSession(f.input,'First',[],[])
    f.provider.receiveMessage(id,'inbox:one','origin','Please check PR 12.')
    f.provider.receiveMessage(id,'inbox:one','origin','Please check PR 12.')
    expect(f.replies.length).toBe(1)
    const offer=f.provider.toolInboxNotice(id)!
    expect(offer.text).toContain('Please check PR 12.')
    expect(offer.text).toContain('"source":"origin"')
    expect(f.provider.toolInboxNotice(id)).toBeUndefined()
    offer.lost()
    const retried=f.provider.toolInboxNotice(id)!
    expect(retried.text).toBe(offer.text)
    retried.sent()
    expect(f.provider.toolInboxNotice(id)).toBeUndefined()
    expect(f.mailbox.inbox(id).result).toMatchObject({total:1,messages:[{source:'origin',text:'Please check PR 12.'}]})
    const turns=conversationTurns((await f.provider.snapshot(id)).items,true)
    expect(turns[0].messages).toContainEqual(expect.objectContaining({text:'Please check PR 12.'}))
    await f.finish(id)
    await f.provider.send(id,'Review the messages.',[],[])
    expect(f.requests.at(-1)?.[1].prompt[0].text).toBe('Review the messages.')
    expect(f.mailbox.records(id).find(item=>item.id==='inbox:one')).toMatchObject({includedInPrompt:true})
    await f.finish(id)
    await f.provider.send(id,'Continue.',[],[])
    expect(f.requests.at(-1)?.[1].prompt[0].text).toBe('Continue.')
    await f.finish(id)
    f.store.flush()
  })

  it('respects durable dispatch receipts when the Google journal also holds the original message',async()=>{
    const f=fixture()
    await f.provider.login(f.account.id)
    const id=await f.provider.startSession(f.input,'First',[],[])
    for(const state of ['dispatching','submitted','unconfirmed'] as const){
      const key='mail-'+state
      f.provider.receiveMessage(id,key,'origin','Retained note '+state)
      f.mailbox.relay(id,[key],state)
    }
    expect(f.provider.toolInboxNotice(id)).toBeUndefined()
    expect(f.mailbox.inbox(id).result.total).toBe(3)
    await f.finish(id)
    await f.provider.send(id,'Continue.',[],[])
    expect(f.requests.at(-1)?.[1].prompt[0].text).toBe('Continue.')
    await f.finish(id)
    f.store.flush()
  })

  it('never repeats a message given in a tool answer after the turn is cancelled, and keeps the one that came later',async()=>{
    const f=fixture()
    await f.provider.login(f.account.id)
    const id=await f.provider.startSession(f.input,'Start',[],[])
    f.provider.receiveMessage(id,'inbox:active','source','Interrupted note')
    const sent=vi.fn(async(_id:string,_text:string)=>{}),held=new HeldMail({store:f.store,mailbox:f.mailbox,summary:key=>f.provider.summary(key),ready:()=>true,send:sent,failed:()=>{}})
    held.record(id,'inbox:active')
    f.provider.toolInboxNotice(id)!.sent()
    await f.provider.interrupt(id)
    await vi.waitFor(()=>expect(f.provider.summary(id)?.status).toBe('idle'))
    await held.flush(id)
    expect(sent).not.toHaveBeenCalled();expect(held.has(id)).toBe(false)
    f.provider.receiveMessage(id,'inbox:idle','source','Idle note')
    expect(f.provider.toolInboxNotice(id)).toBeUndefined()
    expect(f.replies).toHaveLength(1)
    await f.provider.send(id,'Read what is new.',[],[])
    const wire=f.requests.at(-1)?.[1].prompt[0].text
    expect(wire).not.toContain('Interrupted note')
    expect(wire).toContain('Idle note')
    await f.finish(id)
    await f.provider.send(id,'Continue.',[],[])
    expect(f.requests.at(-1)?.[1].prompt[0].text).toBe('Continue.')
    await f.finish(id)
    f.store.flush()
  })

  it('loads a cold timeline in slices before a prompt reads its held mail',async()=>{
    const f=fixture()
    await f.provider.login(f.account.id)
    const id=await f.provider.startSession(f.input,'Start',[],[])
    await f.finish(id)
    f.provider.receiveMessage(id,'inbox:cold','source','Cold note')
    // Evicted from memory: only the file holds the timeline now.
    const cold=new ConversationJournal(join(f.root,'journal'))
    f.deps.journal=cold;f.deps.mailbox=new ConversationMailbox(new ConversationJournal(join(f.root,'mailbox')),cold)
    const read=vi.spyOn(cold,'read'),readAsync=vi.spyOn(cold,'readAsync')
    await f.provider.send(id,'Read it.',[],[])
    expect(f.requests.at(-1)?.[1].prompt[0].text).toContain('Cold note')
    expect(readAsync).toHaveBeenCalledWith(id)
    expect(readAsync.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[0])
    await f.finish(id)
    f.store.flush()
  })

  it('records only the inbox page returned to the active engine and retains unreturned mail',async()=>{
    const f=fixture()
    await f.provider.login(f.account.id)
    const id=await f.provider.startSession(f.input,'Read updates',[],[])
    for(let n=1;n<=6;n++)f.provider.receiveMessage(id,'mail-'+n,'origin','Note '+n)
    const first=f.mailbox.inbox(id,0)
    expect(first.result.next_offset).toBe(4)
    first.received()
    const next=f.provider.toolInboxNotice(id)!
    expect(next.text).toContain('Note 5')
    expect(next.text).not.toContain('Note 4')
    next.lost()
    await f.finish(id)
    expect(f.mailbox.given(id,'mail-4')).toBe(true)
    expect(f.mailbox.given(id,'mail-5')).toBe(false)
    await f.provider.send(id,'Review what remains',[],[])
    expect(f.requests.at(-1)?.[1].prompt[0].text).toContain('Note 6')
    expect(f.requests.at(-1)?.[1].prompt[0].text).not.toContain('Note 3')
    await f.finish(id)
    f.store.flush()
  })

  it('copies a conversation into an independent native session only on a new user message', async () => {
    const f = fixture()
    await f.provider.login(f.account.id)
    const id = await f.provider.startSession({ ...f.input, projectId:'project' }, 'Original request', [], [])
    f.update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Original answer'}})
    await f.finish(id)
    const before = f.requests.length
    const copy = await f.provider.fork(id)
    expect(f.requests.length).toBe(before)
    expect(copy).not.toBe(id)
    expect(f.store.session(copy)).toMatchObject({ projectId:'project', cwd:f.root, model:f.input.model })
    expect(f.store.session(copy).antigravitySessionId).toBeUndefined()
    expect((await f.provider.snapshot(copy)).items).toEqual((await f.provider.snapshot(id)).items)
    await f.provider.send(copy, 'Explore another option', [], [])
    expect(f.requests.slice(before).some(([m]) => m === 'session/new')).toBe(true)
    expect(f.requests.slice(before).some(([m]) => m === 'session/resume')).toBe(false)
    const wire = f.requests.at(-1)?.[1].prompt[0].text
    expect(wire).toContain('Original answer')
    expect(wire).toContain('Explore another option')
    await f.finish(copy)
    expect(f.store.session(copy).handoffContext).toBeUndefined()
    expect((await f.provider.snapshot(id)).items).toHaveLength(2)
    f.store.flush()
  })

  it('gives a copied conversation its received messages as context, not again as new mail', async () => {
    const f = fixture()
    await f.provider.login(f.account.id)
    const id = await f.provider.startSession(f.input, 'Original request', [], [])
    f.provider.receiveMessage(id, 'mail-given', 'origin', 'Given note');f.provider.toolInboxNotice(id)!.sent()
    f.provider.receiveMessage(id, 'mail-new', 'origin', 'New note')
    await f.finish(id)
    const copy = await f.provider.fork(id)
    await f.provider.send(copy, 'Explore another option', [], [])
    const wire = f.requests.at(-1)?.[1].prompt[0].text
    expect(wire.split('Given note')).toHaveLength(2);expect(wire.split('New note')).toHaveLength(2)
    expect(wire).not.toContain('Quoted incoming Apex messages')
    await f.finish(copy)
    // The original still has its new message to read.
    await f.provider.send(id, 'Continue', [], [])
    expect(f.requests.at(-1)?.[1].prompt[0].text).toContain('New note')
    await f.finish(id)
    f.store.flush()
  })

  it('hands the same local conversation to and from Google after an explicit Mac account change', async () => {
    const f = fixture()
    await f.provider.login(f.account.id)
    const other = { ...f.account, id:'claude-fixture', provider:'claude' as const, loggedIn:true, models:undefined }
    const id = 'existing-claude-thread'
    const first = { id:'first', kind:'user', text:'Previous task' }
    f.store.patchSession(id, { createdInRelais:true, provider:'claude', accountId:other.id, cwd:f.root, model:'opus', permissionMode:'default' })
    f.store.patchPrefs({ antigravityDefaultMode:'bypassPermissions' })
    let previousStatus = 'running'
    const claude = { interrupt:vi.fn(async () => {previousStatus='idle'}), releaseSession:vi.fn(), snapshot: async () => ({ id, items:[first], status:previousStatus }) }
    const engines = new Engines({ store:f.store, journal:f.journal, antigravity:f.provider, claude:claude as never,
      codex:{owns:()=>false} as never, accounts:{get:(accountId:string)=>accountId===other.id?other:f.store.account(accountId)} as never,
      catalog:{summary:()=>({...f.store.session(id), id, title:'My task', status:previousStatus})} as never, changed:()=>{}, emit:()=>{} })
    const patch = { accountId:f.account.id }
    await expect(engines.update(id,patch)).rejects.toThrow('composeur')
    const before = f.requests.length
    await engines.update(id,patch,false,undefined,true)
    expect(claude.interrupt).toHaveBeenCalledWith(id,'foreground')
    expect(f.requests.length).toBe(before)
    expect(engines.summary(id)).toMatchObject({ provider:'antigravity', cwd:f.root, permissionMode:'bypassPermissions', model:'gemini-4-neon' })
    expect((await engines.snapshot(id)).items[0]).toEqual(first)
    await engines.send(id,'New task',[],[],undefined,false,true)
    expect(f.requests.at(-1)?.[1].prompt[0].text).toContain('Previous task')
    f.update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Partial Google review'}})
    await engines.update(id,{accountId:other.id},false,undefined,true)
    expect(f.notifications).toContainEqual(['session/cancel',{sessionId:'native-1'}])
    expect(f.store.session(id).nativeSegments?.at(-1)).toMatchObject({provider:'antigravity',nativeId:'native-1'})
    expect(f.store.session(id).antigravitySessionId).toBeUndefined()
    expect(f.store.session(id).handoffContext).toContain('New task')
    expect(f.store.session(id).handoffContext).toContain('Partial Google review')
    f.store.flush()
  })

  it('accepts direct inter-conversation creation and messaging while honoring cancellation guards', async () => {
    const f = fixture()
    const engines = new Engines({
      store:f.store, journal:f.journal,
      accounts:{get:()=>f.store.account(f.account.id)} as never,
      codex:{owns:()=>false} as never, claude:{} as never, catalog:{} as never,
      antigravity:f.provider, changed:()=>{}, emit:()=>{}
    })
    await f.provider.login(f.account.id)
    expect(()=>engines.start(f.input,'Cancelled prompt',[],[],()=>false)).toThrow('annul')
    const id = await engines.start(f.input,'Delegated prompt',[])
    await f.finish(id)
    await expect(engines.send(id,'Cancelled reply',[],[],()=>false,true)).rejects.toThrow('annul')
    expect(f.requests.filter(([method])=>method==='session/prompt')).toHaveLength(1)
    await engines.send(id,'Direct message from another conversation',[],[],()=>true,true)
    expect(f.requests.filter(([method])=>method==='session/prompt')).toHaveLength(2)
    await f.finish(id)
    await engines.send(id,'Reply from the iPhone composer',[],[],undefined,false,'phone')
    expect(f.requests.filter(([method])=>method==='session/prompt')).toHaveLength(3)
    await f.finish(id)
    f.store.flush()
  })

  it('reopens a working Google thread from disk, then resumes the same cwd, account and native session once in batch',async()=>{
    const f=fixture()
    await f.provider.login(f.account.id)
    const wire=(store:Store,google:Antigravity)=>{
      const engines=new Engines({store,journal:f.journal,antigravity:google,
        accounts:{get:(id:string)=>store.account(id)} as never,codex:{owns:()=>false,workingIds:()=>[]} as never,
        claude:{workingIds:()=>[]} as never,catalog:{} as never,changed:()=>{},emit:()=>{}})
      return new InterruptedWork({store,active:()=>engines.workingConversations(),context:id=>engines.recoveryContext(id),
        unavailable:()=>undefined,changed:()=>{},send:(id,text,valid,interactive,messageId)=>engines.send(id,text,[],[],valid,false,interactive,messageId)})
    }
    const id=await f.provider.startSession({...f.input,permissionMode:'bypassPermissions'},'Review the spec',[],[])
    const before=wire(f.store,f.provider)
    before.prepareQuit()
    await f.provider.shutdown()
    f.store.flush()
    const store=new Store(f.root),google=new Antigravity({...f.deps,store,resumeReceipt:(id,key,state)=>reopened.googleReceipt(id,key,state)})
    const reopened=wire(store,google)
    expect(reopened.view().conversations).toMatchObject([{id,provider:'antigravity',uncertain:false}])
    expect(f.requests.filter(([method])=>method==='session/prompt')).toHaveLength(1)
    const [resumed]=await Promise.all([reopened.resume(),reopened.resume()])
    expect(resumed).toEqual({started:0,failed:0,uncertain:0,awaiting:1})
    reopened.sync()
    expect(reopened.view().conversations).toMatchObject([{id,confirming:true}])
    await reopened.resume()
    expect(f.requests.filter(([method])=>method==='session/prompt').map(([,p])=>[p.sessionId,p.prompt[0].text])).toEqual([
      ['native-1','Review the spec'],['native-1',RESUME_INTERRUPTED_PROMPT]])
    expect(f.requests).toContainEqual(['session/resume',{sessionId:'native-1',cwd:f.root,mcpServers:[]}])
    expect(google.summary(id)).toMatchObject({accountId:f.account.id,model:f.input.model,permissionMode:'bypassPermissions'})
    const file=f.permission({toolCall:{title:'Read spec'},options:[{optionId:'ok',name:'Allow',kind:'allow_once'}]})
    await expect(file).resolves.toEqual({outcome:{outcome:'selected',optionId:'ok'}})
    expect(reopened.view().conversations).toEqual([])
    expect((await google.snapshot(id)).pending).toEqual([])
    expect(f.journal.read(id).at(-1)).toMatchObject({kind:'user',delivery:'sent',resumeRequest:true})
    await google.shutdown()
    expect(google.summary(id)?.googleResume).toBe('suggested')
    store.flush()
  })

  it('keeps a lost Google resume visible for review and a setup failure safely retryable',async()=>{
    const f=fixture()
    await f.provider.login(f.account.id)
    const id=await f.provider.startSession(f.input,'Original task',[],[])
    await f.provider.interrupt(id)
    expect(f.provider.summary(id)?.googleResume).toBe('suggested')
    const google=new Antigravity({...f.deps,resumeReceipt:(id,key,state)=>recovery.googleReceipt(id,key,state)})
    const context={id,title:'Original task',accountId:f.account.id,provider:'antigravity' as const,nativeId:'native-1'}
    const recovery:InterruptedWork=new InterruptedWork({store:f.store,active:()=>google.workingIds().map(()=>context),context:()=>context,unavailable:()=>undefined,
      changed:()=>{},send:(id,text,valid,_interactive,key)=>google.send(id,text,[],[],valid,key)})
    f.deps.connect.mockRejectedValueOnce(Error('Google connection unavailable'))
    expect(await recovery.resume(id,true)).toMatchObject({failed:1})
    expect(f.replies).toHaveLength(1)
    expect(await recovery.resume(id)).toEqual({started:0,failed:0,uncertain:0,awaiting:1})
    const receipt=f.store.state.recovery![id].receiptId!
    recovery.googleReceipt(id,'unrelated','started')
    expect(recovery.view().conversations[0].confirming).toBe(true)
    f.replies.at(-1)!.reject(Error('Lost connection'))
    await vi.waitFor(()=>expect(recovery.view().conversations[0]?.uncertain).toBe(true))
    expect(f.store.state.recovery![id].receiptId).toBe(receipt)
    await recovery.resume()
    await expect(recovery.resume(id,true)).rejects.toThrow()
    expect(f.replies).toHaveLength(2)
    f.store.flush()
  })
  it('records a tool-only restart, preserves a later disconnect in the batch and keeps a clean finish out',async()=>{
    const f=fixture()
    await f.provider.login(f.account.id)
    const id=await f.provider.startSession(f.input,'Original task',[],[])
    await f.provider.interrupt(id)
    const context={id,title:'Original task',accountId:f.account.id,provider:'antigravity' as const,nativeId:'native-1'}
    const google=new Antigravity({...f.deps,resumeReceipt:(id,key,state)=>recovery.googleReceipt(id,key,state),
      connectionLost:(id,confirmed)=>recovery.googleConnectionLost(id,confirmed)})
    const recovery:InterruptedWork=new InterruptedWork({store:f.store,active:()=>google.workingIds().map(()=>context),context:()=>context,unavailable:()=>undefined,
      changed:()=>{},send:(id,text,valid,_interactive,key)=>google.send(id,text,[],[],valid,key)})
    expect((await recovery.resume(id,true)).awaiting).toBe(1)
    const key=f.store.state.recovery![id].receiptId
    f.update({sessionUpdate:'tool_call_update',toolCallId:'one',title:'Check status',status:'in_progress'})
    expect(f.journal.read(id).find(item=>item.id===key)).toMatchObject({resumeRequest:true,delivery:'sent'})
    expect(recovery.view().conversations).toEqual([])
    f.replies.at(-1)!.reject(Error('Connection dropped'))
    await vi.waitFor(()=>expect(recovery.view().conversations[0]).toMatchObject({id,uncertain:false}))
    recovery.sync()
    expect((await recovery.resume()).awaiting).toBe(1)
    f.replies.at(-1)!.resolve({stopReason:'end_turn'})
    await vi.waitFor(()=>expect(google.summary(id)?.status).toBe('idle'))
    recovery.sync()
    expect(recovery.view().conversations).toEqual([])
    expect(google.summary(id)?.googleResume).toBe('available')
    f.store.patchSession(id,{antigravitySessionId:'different-native-id'})
    const count=f.replies.length
    await expect(google.send(id,'Continue',[],[])).rejects.toThrow('autre session')
    expect(f.replies).toHaveLength(count)
    f.store.flush()
  })

  it('delivers messages directly across Claude, Codex and Google chats without extra clicks', async () => {
    const f = fixture()
    await f.provider.login(f.account.id)
    const claudeSent: [string, string][] = [], codexSent: [string, string][] = []
    const claudeAccount = { id: 'claude-acc', kind: 'cli' as const, provider: 'claude' as const, configDir: null, label: 'Claude', letter: 'C', color: '#000', loggedIn: true }
    const codexAccount = { id: 'codex-acc', kind: 'cli' as const, provider: 'codex' as const, configDir: null, label: 'Codex', letter: 'O', color: '#111', loggedIn: true, models: [{ value: 'gpt-6', label: 'GPT-6' }] }
    f.store.state.accounts.push(claudeAccount, codexAccount)
    f.store.patchSession('claude-chat', { provider: 'claude', accountId: claudeAccount.id, cwd: f.root, model: 'opus', createdInRelais: true })
    f.store.patchSession('codex-chat', { provider: 'codex', accountId: codexAccount.id, cwd: f.root, model: 'gpt-6', createdInRelais: true })
    const claudeSummary = { id: 'claude-chat', title: 'Claude chat', cwd: f.root, accountId: claudeAccount.id, provider: 'claude' as const, model: 'opus', pinned: false, archived: false, lastActivityAt: 1, source: 'relais' as const, hasTranscript: true, status: 'idle' as const, heldElsewhere: false }
    const codexSummary = { id: 'codex-chat', title: 'Codex chat', cwd: f.root, accountId: codexAccount.id, provider: 'codex' as const, model: 'gpt-6', pinned: false, archived: false, lastActivityAt: 2, source: 'relais' as const, hasTranscript: true, status: 'idle' as const, heldElsewhere: false }
    const engines = new Engines({
      store: f.store, journal: f.journal, antigravity: f.provider,
      accounts: { get: (id: string) => f.store.account(id) } as never,
      catalog: { summaries: () => [claudeSummary], summary: (id: string) => id === 'claude-chat' ? claudeSummary : undefined } as never,
      claude: { send: vi.fn(async (id: string, text: string) => { claudeSent.push([id, text]) }), hasPendingRequests: () => false, workingIds: () => [], busyIds: () => [] } as never,
      codex: { owns: (id: string) => id === 'codex-chat', summaries: () => [codexSummary], summary: (id: string) => id === 'codex-chat' ? codexSummary : undefined, send: vi.fn(async (id: string, text: string) => { codexSent.push([id, text]) }), hasPendingRequests: () => false, workingIds: () => [], busyIds: () => [] } as never,
      changed: () => {}, emit: () => {}
    })
    const googleA = await engines.start(f.input, 'Google chat A', [])
    await f.finish(googleA)
    const googleB = await engines.start(f.input, 'Google chat B', [])
    await f.finish(googleB)
    const orchestration = new Orchestration({
      store: f.store, summaries: () => engines.summaries(), snapshot: id => engines.snapshot(id),
      place: () => {}, start: (input, prompt, valid, org) => engines.start(input, prompt, [], [], valid, org),
      send: (id, text, valid) => engines.send(id, text, [], [], valid, true),
      deliverGoogle: (id, key, source, text) => f.provider.receiveMessage(id, key, source, text),
      hasPending: id => engines.hasPendingRequests(id), changed: () => {}
    })
    const promptsBefore = f.requests.filter(([m]) => m === 'session/prompt').length
    // Claude -> idle Google starts Google turn immediately.
    expect(await orchestration.sendMessage('claude-chat', { request_id: 'c-to-ga', target_id: googleA, message: 'Check schema' })).toMatchObject({ delivery: 'submitted', execution: 'submitted_to_engine' })
    expect(f.requests.filter(([m]) => m === 'session/prompt')).toHaveLength(promptsBefore + 1)
    expect(f.requests.at(-1)?.[1].prompt[0].text).toContain('Check schema')
    // Codex -> running Google steers active Google turn immediately.
    expect(await orchestration.sendMessage('codex-chat', { request_id: 'o-to-ga', target_id: googleA, message: 'Also check migration' })).toMatchObject({ delivery: 'submitted', execution: 'submitted_to_engine' })
    expect(f.requests.filter(([m]) => m === 'session/prompt')).toHaveLength(promptsBefore + 2)
    expect(f.requests.at(-1)?.[1].prompt[0].text).toContain('Also check migration')
    for (const r of f.replies) r.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(f.provider.summary(googleA)?.status).toBe('idle'))
    // Google -> idle Google, Google -> Claude, Google -> Codex all submit directly.
    expect(await orchestration.sendMessage(googleA, { request_id: 'ga-to-gb', target_id: googleB, message: 'Sync findings' })).toMatchObject({ delivery: 'submitted', execution: 'submitted_to_engine' })
    await f.finish(googleB)
    expect(await orchestration.sendMessage(googleB, { request_id: 'gb-to-c', target_id: 'claude-chat', message: 'Ready for Claude' })).toMatchObject({ delivery: 'submitted', execution: 'submitted_to_engine' })
    expect(await orchestration.sendMessage(googleB, { request_id: 'gb-to-o', target_id: 'codex-chat', message: 'Ready for Codex' })).toMatchObject({ delivery: 'submitted', execution: 'submitted_to_engine' })
    expect(claudeSent[0]?.[1]).toContain('Ready for Claude')
    expect(codexSent[0]?.[1]).toContain('Ready for Codex')
    f.store.flush()
  })

  it('keeps the ACP worker alive across turns, reuses it, and reaps it only when truly idle', async () => {
    const releaseTools = vi.fn()
    const f = fixture({ releaseTools, idleStopMs: 80 })
    await f.provider.login(f.account.id)
    const connectsAfterLogin = f.deps.connect.mock.calls.length
    const closesAfterLogin = f.closes
    const id = await f.provider.startSession(f.input, 'Turn 1', [], [])
    await f.finish(id)
    expect(f.closes).toBe(closesAfterLogin)
    expect(releaseTools).not.toHaveBeenCalled()
    expect(f.provider.busyIds()).toEqual([])
    expect(f.provider.workingIds()).toEqual([])

    // Sending a second turn reuses the live worker without spawning a new process or calling session/resume.
    await f.provider.send(id, 'Turn 2', [], [])
    expect(f.deps.connect).toHaveBeenCalledTimes(connectsAfterLogin + 1)
    expect(f.requests.some(([method]) => method === 'session/resume')).toBe(false)
    await f.finish(id)

    // Once idle past idleStopMs with no background work, the reaper closes the worker and releases tools.
    await vi.waitFor(() => expect(releaseTools).toHaveBeenCalledWith(id), { timeout: 1000 })
    expect(f.closes).toBeGreaterThan(closesAfterLogin)
    expect(f.requests).toContainEqual(['session/close', { sessionId: 'native-1' }])
  })

  it('keeps background tasks and subagents alive across end_turn, syncs reactive wakeups and deduplicates replay on the next prompt', async () => {
    const notify = vi.fn(), releaseTools = vi.fn()
    const profileDir = mkdtempSync(join(tmpdir(), 'apex-acp-profile-')); dirs.push(profileDir)
    const f = fixture({ profileDir, notify, releaseTools, idleStopMs: 90, pollMs: 25 })
    await f.provider.login(f.account.id)
    const closesAfterLogin = f.closes
    const paths = antigravityTranscriptPaths(profileDir, 'native-1')!
    mkdirSync(join(profileDir, 'antigravity-cli', 'brain', 'native-1', '.system_generated', 'logs'), { recursive: true })
    const writeSteps = (compact: object[], full?: object[]) => {
      writeFileSync(paths.compact, compact.map(s => JSON.stringify(s)).join('\n') + '\n')
      if (full) writeFileSync(paths.full, full.map(s => JSON.stringify(s)).join('\n') + '\n')
    }

    const id = await f.provider.startSession({ ...f.input, permissionMode: 'bypassPermissions' }, 'Run 21h simulation', [], [])
    f.update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', name: 'run_command', title: 'Run simulation', status: 'in_progress' })
    f.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Simulation started.' } })
    const baseSteps = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Run 21h simulation' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"python sim.py"', toolSummary: '"21h simulation"' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-11-20\nTool is running as a background task with task id: native-1/task-2\nTask Description: 21h adversarial simulation' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Simulation started.' }
    ]
    writeSteps(baseSteps)
    await f.finish(id)

    // Worker stays alive, background task is exposed, workingIds/busyIds track it, and reaper does not kill it.
    expect(f.closes).toBe(closesAfterLogin)
    expect(releaseTools).not.toHaveBeenCalled()
    expect(f.provider.summary(id)?.background).toMatchObject({ count: 1, tasks: [{ id: 'native-1/task-2', label: '21h adversarial simulation' }] })
    expect((await f.provider.snapshot(id)).background?.count).toBe(1)
    expect(f.provider.workingIds()).toEqual([id])
    expect(f.provider.busyIds()).toEqual([id])

    // Wait longer than idleStopMs to confirm the reaper does NOT kill a worker with active background work.
    await new Promise(resolve => setTimeout(resolve, 140))
    expect(f.closes).toBe(closesAfterLogin)

    // Background task finishes and triggers a reactive continuation with a tool step and a truncated final reply.
    const reactiveStart = [
      ...baseSteps,
      { step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native-1/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id "native-1/task-2" finished with result:\nDONE\n</SYSTEM_MESSAGE>' },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { Path: '"/tmp/result.txt"' } }] }
    ]
    writeSteps(reactiveStart)
    await vi.waitFor(() => expect(f.provider.summary(id)?.status).toBe('running'), { timeout: 1000 })
    expect(f.provider.summary(id)?.background).toBeUndefined()

    const fullAnswer = 'Head-to-head comparison complete: Plan B wins across all 21h windows.'
    const reactiveDoneCompact = [
      ...reactiveStart,
      { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Plan B PnL +4.2%' },
      { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', thinking: 'Checking final numbers.', content: 'Head-to-head...', truncated_fields: ['content'] }
    ]
    const reactiveDoneFull = [
      ...reactiveStart,
      { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Plan B PnL +4.2%' },
      { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', thinking: 'Checking final numbers.', content: fullAnswer }
    ]
    writeSteps(reactiveDoneCompact, reactiveDoneFull)

    await vi.waitFor(() => expect(f.provider.summary(id)?.status).toBe('idle'), { timeout: 1000 })
    const itemsAfterReactive = f.journal.read(id)
    expect(itemsAfterReactive).toContainEqual(expect.objectContaining({ kind: 'text', phase: 'final', text: fullAnswer }))
    expect(itemsAfterReactive).toContainEqual(expect.objectContaining({ kind: 'tool', name: 'Run read_file', done: true, result: 'Plan B PnL +4.2%' }))
    expect(notify).toHaveBeenLastCalledWith(id, expect.any(String), expect.stringContaining('Head-to-head comparison complete'), 'result')

    // Next user prompt on the same worker: Antigravity ACP replays the reactive chunks before user_message_chunk.
    await f.provider.send(id, 'Any caveats?', [], [])
    f.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking final numbers.' } })
    f.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: fullAnswer } })
    f.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Any caveats?' } })
    f.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Only funding slippage.' } })
    await f.finish(id)

    const finalTexts = f.journal.read(id).filter(item => item.kind === 'text').map(item => item.text)
    expect(finalTexts).toEqual(['Simulation started.', fullAnswer, 'Only funding slippage.'])
  })

  it('tracks active Google background work in InterruptedWork on quit and stops it on local interrupt', async () => {
    const releaseTools = vi.fn()
    const f = fixture({ releaseTools })
    await f.provider.login(f.account.id)
    const id = await f.provider.startSession({ ...f.input, permissionMode: 'bypassPermissions' }, 'Launch subagent', [], [])
    // Even without disk transcripts, an unfinished run_command or created subagent is tracked as background work.
    f.update({ sessionUpdate: 'tool_call', toolCallId: 'sub-1', name: 'invoke_subagent', title: 'Codebase Researcher', status: 'completed',
      rawOutput: 'Created the following subagent:\n{"conversationId":"sub-uuid-1"}' })
    await f.finish(id)
    expect(f.provider.summary(id)?.background).toMatchObject({ count: 1, tasks: [{ id: 'sub-uuid-1', label: 'Codebase Researcher' }] })
    expect(f.provider.workingIds()).toEqual([id])

    const engines = new Engines({
      store: f.store, journal: f.journal, antigravity: f.provider,
      accounts: { get: (accountId: string) => f.store.account(accountId) } as never,
      codex: { owns: () => false, workingIds: () => [], busyIds: () => [] } as never,
      claude: { workingIds: () => [], busyIds: () => [] } as never,
      catalog: {} as never, changed: () => {}, emit: () => {}
    })
    const recovery = new InterruptedWork({
      store: f.store, active: () => engines.workingConversations(), context: cid => engines.recoveryContext(cid),
      unavailable: () => undefined, changed: () => {},
      send: (cid, text, valid, interactive, key) => engines.send(cid, text, [], [], valid, false, interactive, key)
    })
    recovery.sync()
    expect(f.store.state.recovery?.[id]).toMatchObject({ phase: 'working', provider: 'antigravity', nativeId: 'native-1' })

    // LocalStopButton stops background work and releases MCP tools.
    await engines.interrupt(id, 'local')
    expect(f.provider.summary(id)?.background).toBeUndefined()
    expect(f.provider.workingIds()).toEqual([])
    expect(releaseTools).toHaveBeenCalledWith(id)
  })

  it('reports an unexpected worker crash during background work as unconfirmed and recoverable', async () => {
    const releaseTools = vi.fn(), connectionLost = vi.fn()
    const f = fixture({ releaseTools, connectionLost })
    await f.provider.login(f.account.id)
    const id = await f.provider.startSession(f.input, 'Long command', [], [])
    f.update({ sessionUpdate: 'tool_call', toolCallId: 'cmd-1', name: 'run_command', title: 'Long build', status: 'in_progress' })
    await f.finish(id)
    expect(f.provider.summary(id)?.background?.count).toBe(1)

    // Simulate unexpected ACP process exit while background command is running.
    f.triggerClose()
    expect(releaseTools).toHaveBeenCalledWith(id)
    expect(connectionLost).toHaveBeenCalledWith(id, true)
    expect(f.provider.summary(id)?.googleResume).toBe('suggested')
    expect(f.events).toContainEqual(expect.objectContaining({
      type: 'session', sessionId: id,
      event: expect.objectContaining({ type: 'background', state: expect.objectContaining({ count: 1, unconfirmed: true }) })
    }))
    expect(f.journal.read(id)).toContainEqual(expect.objectContaining({ kind: 'notice', tone: 'error', text: expect.stringContaining('arrière-plan') }))
  })

  it('analyzes Antigravity transcript tasks, timers, crons, subagents, cancellations and restart boundaries accurately', () => {
    const steps = [
      // Pre-worker dead task from an earlier process: must be ignored via workerStartStep = 3.
      { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"old"' } }] },
      { step_index: 1, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: old/task-1\nTask Description: Old task' },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Old' },
      // Current worker starts at step 3.
      { step_index: 3, type: 'USER_INPUT', status: 'DONE', content: 'Go' },
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
        { name: 'run_command', args: { CommandLine: '"sleep 60"', toolSummary: '"Sim"' } },
        { name: 'schedule', args: { DurationSeconds: '30', Prompt: '"Check"' } },
        { name: 'schedule', args: { CronExpression: '"*/5 * * * *"', Prompt: '"Poll"' } },
        { name: 'invoke_subagent', args: { Role: '"Verifier"' } },
        { name: 'invoke_subagent', args: { Role: '"Researcher"' } }
      ] },
      { step_index: 5, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: cur/task-5\nTask Description: Sim' },
      { step_index: 6, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: cur/task-6\nTask Description: Timer: 30s, Prompt: Check' },
      { step_index: 7, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: cur/task-7\nTask Description: Cron: */5 * * * *, Prompt: Poll' },
      { step_index: 8, type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\n{"conversationId":"sub-a"}' },
      { step_index: 9, type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\n{"conversationId":"sub-b"}' },
      { step_index: 10, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Launched all.' }
    ]
    const initial = analyzeAntigravityBackground(steps, 3, 10)
    expect(initial.tasks.map(t => [t.id, t.kind])).toEqual([
      ['cur/task-5', 'task'],
      ['cur/task-6', 'timer'],
      ['cur/task-7', 'timer'],
      ['sub-a', 'subagent'],
      ['sub-b', 'subagent']
    ])
    expect(initial.reactiveRunning).toBe(false)

    // Task 5 finishes, timer 6 fires, recurring cron 7 ticks (stays active!), sub-a goes idle, sub-b is killed.
    const afterEvents = [
      ...steps,
      { step_index: 11, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=cur/task-5 priority=HIGH content=Task id "cur/task-5" finished with result: ok' },
      { step_index: 12, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=cur/task-6 priority=HIGH content=Timer fired' },
      { step_index: 13, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=cur/task-7 priority=HIGH content=Poll' },
      { step_index: 14, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=system priority=HIGH content=Subagent sub-a has gone idle.' },
      { step_index: 15, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_subagents', args: { Action: '"kill"', ConversationIds: '["sub-b"]' } }] },
      { step_index: 16, type: 'GENERIC', status: 'DONE', content: 'Successfully killed 1 subagent(s)' }
    ]
    const mid = analyzeAntigravityBackground(afterEvents, 3, 10)
    expect(mid.tasks.map(t => t.id)).toEqual(['cur/task-7'])
    expect(mid.reactiveRunning).toBe(true)

    // Cancelling the cron clears it; reactive response finishes cleanly.
    const doneSteps = [
      ...afterEvents,
      { step_index: 17, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_task', args: { Action: '"kill"', TaskId: '"cur/task-7"' } }] },
      { step_index: 18, type: 'GENERIC', status: 'DONE', content: 'Task "cur/task-7" cancelled.' },
      { step_index: 19, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'All done.' }
    ]
    const finished = analyzeAntigravityBackground(doneSteps, 3, 10)
    expect(finished.tasks).toEqual([])
    expect(finished.reactiveRunning).toBe(false)

    // Foreground boundary leaves a racing SYSTEM_MESSAGE unsynced.
    const boundary = findForegroundBoundaryStep([...steps, afterEvents[11]], 3, 'Launched all.')
    expect(boundary).toBe(10)

    // Reactive patches preserve tool pairing and final phase.
    const patches = reactivePatchesFromTranscript(doneSteps, 10, 'native-1', 'gemini-pro', () => undefined, [])
    expect(patches.finalText).toBe('All done.')
    expect(patches.patches).toContainEqual(expect.objectContaining({ id: 'ag:native-1:17:tool:0', kind: 'tool', name: 'Run manage_task', done: false }))
    expect(patches.patches).toContainEqual(expect.objectContaining({ id: 'ag:native-1:17:tool:0', done: true, result: 'Task "cur/task-7" cancelled.' }))
    expect(patches.patches).toContainEqual(expect.objectContaining({ kind: 'text', phase: 'final', text: 'All done.' }))
  })

  it('reattaches the ACP stream silently when a reactive turn stalls on a file tool confirmation, auto-approving without phantom user bubbles', async () => {
    const notify = vi.fn()
    const profileDir = mkdtempSync(join(tmpdir(), 'apex-acp-reattach-')); dirs.push(profileDir)
    const f = fixture({ profileDir, notify, idleStopMs: 2000, pollMs: 20, reactiveFileStallMs: 50, reactiveToolStallMs: 500 })
    await f.provider.login(f.account.id)
    const paths = antigravityTranscriptPaths(profileDir, 'native-1')!
    mkdirSync(join(profileDir, 'antigravity-cli', 'brain', 'native-1', '.system_generated', 'logs'), { recursive: true })
    const writeSteps = (steps: object[]) => writeFileSync(paths.compact, steps.map(s => JSON.stringify(s)).join('\n') + '\n')

    const id = await f.provider.startSession({ ...f.input, permissionMode: 'bypassPermissions' }, 'Start background audit', [], [])
    const baseSteps = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Start background audit' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"audit.sh"', toolSummary: '"Run audit"' } }] },
      { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native-1/task-2\nTask Description: Run audit' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Audit launched.' }
    ]
    writeSteps(baseSteps)
    await f.finish(id)
    expect(f.provider.summary(id)?.status).toBe('idle')
    const promptsBefore = f.requests.filter(([m]) => m === 'session/prompt').length

    // Reactive wakeup arrives and stalls on read_file outside cwd (waiting for Tool confirmation with closed ACP stream).
    const stalledSteps = [
      ...baseSteps,
      { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=native-1/task-2 priority=HIGH content=Task id "native-1/task-2" finished with result: ok' },
      { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { Path: '"/other-worktree/pr-578.md"' } }] }
    ]
    writeSteps(stalledSteps)

    // After reactiveFileStallMs, Apex sends a silent whitespace session/prompt to reopen the ACP stream.
    await vi.waitFor(() => expect(f.requests.filter(([m]) => m === 'session/prompt')).toHaveLength(promptsBefore + 1), { timeout: 1000 })
    const silentPrompt = f.requests.filter(([m]) => m === 'session/prompt').at(-1)![1]
    expect(silentPrompt).toEqual({ sessionId: 'native-1', prompt: [{ type: 'text', text: ' ' }] })
    expect(f.provider.workingIds()).toContain(id)

    // Reopened ACP stream immediately sends session/request_permission -> Apex auto-approves allow_once.
    const decision = await f.permission({
      sessionId: 'native-1',
      toolCall: { title: 'File /other-worktree/pr-578.md' },
      options: [{ optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' }]
    })
    expect(decision).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-1' } })

    // Unblocked step 6 finishes, silent whitespace USER_INPUT step 7 lands, and step 8 completes cleanly.
    writeSteps([
      ...stalledSteps,
      { step_index: 6, type: 'GENERIC', status: 'DONE', content: 'PR 578 clean.' },
      { step_index: 7, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n \n</USER_REQUEST>' }
    ])
    // Even while step 7 (silent whitespace USER_INPUT) is the latest step, reactive turn stays running.
    await new Promise(r => setTimeout(r, 60))
    expect(f.provider.summary(id)?.status).toBe('running')

    writeSteps([
      ...stalledSteps,
      { step_index: 6, type: 'GENERIC', status: 'DONE', content: 'PR 578 clean.' },
      { step_index: 7, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n \n</USER_REQUEST>' },
      { step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Audit report verified.' }
    ])
    f.replies.at(-1)!.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(f.provider.summary(id)?.status).toBe('idle'), { timeout: 1000 })

    // Journal has ONLY the original user message (zero phantom whitespace bubble) and has the unblocked reply.
    const items = f.journal.read(id)
    expect(items.filter(item => item.kind === 'user')).toHaveLength(1)
    expect(items.some(item => item.kind === 'text' && item.text === 'Audit report verified.' && item.phase === 'final')).toBe(true)
    expect(notify).toHaveBeenCalledWith(id, expect.any(String), expect.stringContaining('Audit report verified.'), 'result')
    await f.provider.shutdown()
  })

  it('surfaces a PermissionCard in default mode when a reactive turn reattaches and does not reattach prematurely for long bypass shell commands', async () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'apex-acp-default-')); dirs.push(profileDir)
    const f = fixture({ profileDir, idleStopMs: 2000, pollMs: 20, reactiveFileStallMs: 50, reactiveToolStallMs: 400 })
    await f.provider.login(f.account.id)
    const paths = antigravityTranscriptPaths(profileDir, 'native-1')!
    mkdirSync(join(profileDir, 'antigravity-cli', 'brain', 'native-1', '.system_generated', 'logs'), { recursive: true })
    const writeSteps = (steps: object[]) => writeFileSync(paths.compact, steps.map(s => JSON.stringify(s)).join('\n') + '\n')

    // 1. In bypassPermissions, a run_command alone does NOT reattach at reactiveFileStallMs (50ms).
    const id = await f.provider.startSession({ ...f.input, permissionMode: 'bypassPermissions' }, 'Go', [], [])
    const base = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Go' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: '5' } }] },
      { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native-1/task-2\nTask Description: Timer' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting.' }
    ]
    writeSteps(base)
    await f.finish(id)
    const promptsAfterFirst = f.requests.filter(([m]) => m === 'session/prompt').length
    writeSteps([
      ...base,
      { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=native-1/task-2 priority=HIGH content=Timer fired' },
      { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"pnpm test"' } }] }
    ])
    await new Promise(r => setTimeout(r, 120))
    expect(f.requests.filter(([m]) => m === 'session/prompt')).toHaveLength(promptsAfterFirst)

    // 2. Switch to default mode -> reactive tool stall reattaches quickly and delivers PermissionCard to user.
    await f.provider.update(id, { permissionMode: 'default' })
    await vi.waitFor(() => expect(f.requests.filter(([m]) => m === 'session/prompt')).toHaveLength(promptsAfterFirst + 1), { timeout: 1000 })
    const pendingPerm = f.permission({
      sessionId: 'native-1',
      toolCall: { title: 'Run pnpm test' },
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
    })
    await vi.waitFor(() => expect(f.provider.hasPendingRequests(id)).toBe(true))
    expect(f.provider.pendingRequests(id)).toMatchObject([{ provider: 'antigravity', options: [{ id: 'allow-once' }] }])
    expect(f.provider.summary(id)?.status).toBe('waiting')
    // Must never send a second silent reattach for the same step while awaiting user approval.
    await new Promise(r => setTimeout(r, 120))
    expect(f.requests.filter(([m]) => m === 'session/prompt')).toHaveLength(promptsAfterFirst + 1)
    const permEvent = f.events.find(e => e.type === 'session' && e.event.type === 'permission') as any
    f.provider.respond(id, permEvent.event.request.requestId, { behavior: 'allow', updatedInput: { optionId: 'allow-once' } })
    expect(await pendingPerm).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    f.replies.at(-1)!.resolve({ stopReason: 'end_turn' })
    await f.provider.shutdown()
  })

  it('keeps awaitingToolStep active when one tool in a parallel reactive batch finishes while a file tool stays blocked, and avoids false fast-reattach when only run_command remains', async () => {
    const base: TranscriptStep[] = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Go' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting.' }
    ]

    // 1. Parallel ["run_command", "edit_file"] where run_command finishes first -> edit_file remains blocked.
    const partialEdit = analyzeAntigravityBackground([
      ...base,
      { step_index: 2, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=cur/task-0 priority=HIGH content=done' },
      {
        step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"git fetch"' } },
          { name: 'edit_file', args: { Path: '"/outside/README.md"' } }
        ]
      },
      { step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\n\nCommand output:\nerr' }
    ], 0, 1)
    expect(partialEdit.reactiveRunning).toBe(true)
    expect(partialEdit.awaitingToolStep).toEqual({ stepIndex: 4, toolNames: ['edit_file'] })

    // 2. Parallel ["read_file", "read_file"] where 1st fails and another task emits SYSTEM_MESSAGE before 2nd unblocks.
    const partialReadWithSys = analyzeAntigravityBackground([
      ...base,
      { step_index: 2, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=cur/task-0 priority=HIGH content=done' },
      {
        step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE',
        tool_calls: [
          { name: 'read_file', args: { Path: '"/missing.json"' } },
          { name: 'read_file', args: { Path: '"/outside/task.log"' } }
        ]
      },
      { step_index: 4, type: 'GENERIC', status: 'ERROR', content: 'Encountered error in step execution: file does not exist' },
      { step_index: 5, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=cur/task-1 priority=HIGH content=Task id "cur/task-1" finished with result: ok' }
    ], 0, 1)
    expect(partialReadWithSys.reactiveRunning).toBe(true)
    expect(partialReadWithSys.awaitingToolStep).toEqual({ stepIndex: 4, toolNames: ['read_file'] })

    // 3. Parallel ["read_file", "run_command"] where read_file finishes first -> only run_command remains (no fast file stall).
    const onlyShellLeft = analyzeAntigravityBackground([
      ...base,
      { step_index: 2, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=cur/task-0 priority=HIGH content=done' },
      {
        step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE',
        tool_calls: [
          { name: 'read_file', args: { Path: '"/cwd/file.ts"' } },
          { name: 'run_command', args: { CommandLine: '"pnpm test"' } }
        ]
      },
      { step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Showing lines 1-5 of 5\n1: ok' }
    ], 0, 1)
    expect(onlyShellLeft.reactiveRunning).toBe(true)
    expect(onlyShellLeft.awaitingToolStep).toEqual({ stepIndex: 4, toolNames: ['run_command'] })

    // 4. Once all tools in the batch complete, awaitingToolStep clears while the model thinks.
    const allToolsDone = analyzeAntigravityBackground([
      ...base,
      { step_index: 2, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=cur/task-0 priority=HIGH content=done' },
      {
        step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE',
        tool_calls: [
          { name: 'read_file', args: { Path: '"/cwd/file.ts"' } },
          { name: 'run_command', args: { CommandLine: '"pnpm test"' } }
        ]
      },
      { step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Showing lines 1-5 of 5\n1: ok' },
      { step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n\nCommand output:\npass' }
    ], 0, 1)
    expect(allToolsDone.reactiveRunning).toBe(true)
    expect(allToolsDone.awaitingToolStep).toBeUndefined()

    // 5. End-to-end silent reattach in Antigravity provider after run_command finishes while edit_file stays blocked.
    const profileDir = mkdtempSync(join(tmpdir(), 'apex-acp-parallel-reattach-')); dirs.push(profileDir)
    const f = fixture({ profileDir, idleStopMs: 2000, pollMs: 20, reactiveFileStallMs: 50, reactiveToolStallMs: 500 })
    await f.provider.login(f.account.id)
    const paths = antigravityTranscriptPaths(profileDir, 'native-1')!
    mkdirSync(join(profileDir, 'antigravity-cli', 'brain', 'native-1', '.system_generated', 'logs'), { recursive: true })
    const writeSteps = (steps: object[]) => writeFileSync(paths.compact, steps.map(s => JSON.stringify(s)).join('\n') + '\n')

    const id = await f.provider.startSession({ ...f.input, permissionMode: 'bypassPermissions' }, 'Run cleanup', [], [])
    const fgSteps = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Run cleanup' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"ship.sh"', toolSummary: '"Ship"' } }] },
      { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native-1/task-2\nTask Description: Ship' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Started.' }
    ]
    writeSteps(fgSteps)
    await f.finish(id)
    const promptsBefore = f.requests.filter(([m]) => m === 'session/prompt').length

    writeSteps([
      ...fgSteps,
      { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=native-1/task-2 priority=HIGH content=Task id "native-1/task-2" finished with result: ok' },
      {
        step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"rm -rf tmp"' } },
          { name: 'edit_file', args: { Path: '"/outside/README.md"' } }
        ]
      },
      { step_index: 6, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n\nCommand output:\nok' }
    ])

    await vi.waitFor(() => expect(f.requests.filter(([m]) => m === 'session/prompt')).toHaveLength(promptsBefore + 1), { timeout: 1000 })
    const decision = await f.permission({
      sessionId: 'native-1',
      toolCall: { title: 'Edit /outside/README.md' },
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
    })
    expect(decision).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    writeSteps([
      ...fgSteps,
      { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=native-1/task-2 priority=HIGH content=Task id "native-1/task-2" finished with result: ok' },
      {
        step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"rm -rf tmp"' } },
          { name: 'edit_file', args: { Path: '"/outside/README.md"' } }
        ]
      },
      { step_index: 6, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n\nCommand output:\nok' },
      { step_index: 7, type: 'GENERIC', status: 'DONE', content: 'Made 1 replacement in /outside/README.md' },
      { step_index: 8, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n \n</USER_REQUEST>' },
      { step_index: 9, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Cleanup done.' }
    ])
    f.replies.at(-1)!.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(f.provider.summary(id)?.status).toBe('idle'), { timeout: 1000 })
    await f.provider.shutdown()
  })

  it('clears TimerCondition timers on matching messages and reconciles manage_task(list) and idle manage_subagents(list) entries', () => {
    const steps: TranscriptStep[] = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Run audit' },
      {
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"fetch.py"', toolSummary: '"Fetch data"' } },
          { name: 'schedule', args: { DurationSeconds: '75', Prompt: '"Check fetch"', TimerCondition: '"cur/task-2"' } },
          { name: 'schedule', args: { DurationSeconds: '120', Prompt: '"Fallback check"', TimerCondition: '"any"' } },
          { name: 'invoke_subagent', args: { Role: '"Verifier"' } }
        ]
      },
      { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: cur/task-2\nTask Description: Fetch data' },
      { step_index: 3, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: cur/task-3\nTask Description: Timer: 1m 15s, Prompt: Check fetch' },
      { step_index: 4, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: cur/task-4\nTask Description: Timer: 2m, Prompt: Fallback check' },
      { step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Created the following subagent: {"conversationId":"sub-9","role":"Verifier"}' },
      { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Launched.' }
    ]

    expect(analyzeAntigravityBackground(steps, 0, 6).tasks.map(t => t.id)).toEqual(['cur/task-2', 'cur/task-3', 'cur/task-4', 'sub-9'])

    // When cur/task-2 finishes, both TimerCondition="cur/task-2" (task-3) and TimerCondition="any" (task-4) auto-cancel.
    const afterTask2 = analyzeAntigravityBackground([
      ...steps,
      { step_index: 7, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=cur/task-2 priority=HIGH content=Task id "cur/task-2" finished with result: ok' },
      { step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Fetch done, waiting on verifier.' }
    ], 0, 8)
    expect(afterTask2.tasks).toEqual([{ id: 'sub-9', label: 'Verifier', kind: 'subagent' }])

    // manage_subagents(list) with state="idle" clears the subagent instead of re-adding it as active.
    const afterSubList = analyzeAntigravityBackground([
      ...steps,
      { step_index: 7, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=cur/task-2 priority=HIGH content=Task id "cur/task-2" finished with result: ok' },
      { step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_subagents', args: { Action: '"list"' } }] },
      { step_index: 9, type: 'GENERIC', status: 'DONE', content: 'You have 1 active subagent(s):\n[{"conversationId":"sub-9","role":"Verifier [v1]","state":"idle"}]' },
      { step_index: 10, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'All idle.' }
    ], 0, 10)
    expect(afterSubList.tasks).toEqual([])

    // Out-of-order parallel ["run_command", "manage_task(list)"] where manage_task finishes first clears stale tasks but keeps running subagents.
    const staleAndSubSteps: TranscriptStep[] = [
      { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
        { name: 'schedule', args: { DurationSeconds: '300', Prompt: '"Ghost timer"' } },
        { name: 'invoke_subagent', args: { Role: '"Active Worker"' } }
      ] },
      { step_index: 1, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: cur/task-1\nTask Description: Timer: 5m' },
      { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Created the following subagent: {"conversationId":"sub-live","role":"Active Worker"}' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
        { name: 'run_command', args: { CommandLine: '"sleep 1"' } },
        { name: 'manage_task', args: { Action: '"list"' } }
      ] },
      // manage_task finishes BEFORE run_command:
      { step_index: 4, type: 'GENERIC', status: 'DONE', content: 'No background tasks are currently running.' },
      { step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n\nCommand output:\ndone' },
      { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Checked.' }
    ]
    expect(analyzeAntigravityBackground(staleAndSubSteps, 0, 6).tasks).toEqual([
      { id: 'sub-live', label: 'Active Worker', kind: 'subagent' }
    ])

    // Truncated manage_task(list) with brackets inside description resolves via readFullStep and reconciles active cron.
    const fullCronContent = 'You have 1 background task(s) currently running:\n[{"taskId":"cur/task-99","toolName":"schedule","toolSummary":"cron (4 9,18 * * *)","description":"Cron: 4 9,18 * * *, Prompt: Check ?fields[appStoreVersions]=state","isDaemon":true}]'
    const reconciled = analyzeAntigravityBackground([
      { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"stale.sh"' } }] },
      { step_index: 1, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: cur/task-old\nTask Description: stale.sh' },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_task', args: { Action: '"list"' } }] },
      { step_index: 3, type: 'GENERIC', status: 'DONE', truncated_fields: ['content'], content: fullCronContent.slice(0, 110) },
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Done.' }
    ], 0, 4, idx => (idx === 3 ? { step_index: 3, type: 'GENERIC', status: 'DONE', content: fullCronContent } : undefined))
    expect(reconciled.tasks).toEqual([
      { id: 'cur/task-99', label: 'Cron: 4 9,18 * * *, Prompt: Check ?fields[appStoreVersions]=state', kind: 'timer', recurring: true }
    ])

    // USER_INPUT also cancels timers configured with TimerCondition="any" without waiting for manage_task(list).
    const cancelledByUser = analyzeAntigravityBackground([
      { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
        { name: 'schedule', args: { DurationSeconds: '240', Prompt: '"Check PR"', TimerCondition: '"any"' } },
        { name: 'schedule', args: { DurationSeconds: '240', Prompt: '"Keep me"', TimerCondition: '"never"' } }
      ] },
      { step_index: 1, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: cur/task-a\nTask Description: Timer: 4m, Prompt: Check PR' },
      { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: cur/task-b\nTask Description: Timer: 4m, Prompt: Keep me' },
      { step_index: 3, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nAny update?\n</USER_REQUEST>' },
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'All done.' }
    ], 0, 4)
    expect(cancelledByUser.tasks).toEqual([
      { id: 'cur/task-b', label: 'Timer: 4m, Prompt: Keep me', kind: 'timer' }
    ])
  })

  it('reuses incremental Antigravity background state on appends and matches full analysis across random edits and truncations', () => {
    // Cold empty list
    expect(analyzeAntigravityBackground([], 0, 0)).toEqual({ tasks: [], reactiveRunning: false })

    // Incremental reuse: appending steps should not re-parse earlier manage_task(list) JSON steps.
    const listStep: TranscriptStep = {
      step_index: 1,
      type: 'GENERIC',
      status: 'DONE',
      content: 'You have 1 background task(s) currently running:\n[{"taskId":"cur/t1","toolName":"run_command","toolSummary":"build","description":"build"}]'
    }
    const growing: TranscriptStep[] = [
      { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_task', args: { Action: '"list"' } }] },
      listStep
    ]
    const parseSpy = vi.spyOn(JSON, 'parse')
    try {
      const first = analyzeAntigravityBackground(growing, 0, 0)
      expect(first.tasks).toEqual([{ id: 'cur/t1', label: 'build', kind: 'task' }])
      const parsesAfterFirst = parseSpy.mock.calls.length
      for (let i = 2; i < 22; i++) {
        growing.push({ step_index: i, type: 'PLANNER_RESPONSE', status: 'DONE', content: `Step ${i}` })
        const res = analyzeAntigravityBackground(growing.slice(), 0, 0)
        expect(res.tasks).toEqual([{ id: 'cur/t1', label: 'build', kind: 'task' }])
      }
      expect(parseSpy.mock.calls.length).toBe(parsesAfterFirst)
    } finally {
      parseSpy.mockRestore()
    }

    // Randomized equivalence test: append, truncate (shorter list), in-place mutation, replacement, workerStartStep & readFullStep changes.
    let seed = 0x51a7c0de
    const rand = (max: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed % max
    }
    const makeStep = (idx: number): TranscriptStep => {
      const pick = rand(9)
      if (pick === 0) return { step_index: idx, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: `2026-12-28T10:00:${String(idx % 60).padStart(2, '0')}Z`, tool_calls: [{ name: 'run_command', args: { CommandLine: `"cmd-${idx}"`, toolSummary: `"sum-${idx}"` } }] }
      if (pick === 1) return { step_index: idx, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: `2026-12-28T10:00:${String(idx % 60).padStart(2, '0')}Z`, tool_calls: [{ name: 'schedule', args: { DurationSeconds: '60', Prompt: `"p-${idx}"`, TimerCondition: rand(2) ? '"any"' : '"never"', ...(rand(2) ? { CronExpression: '"*/5 * * * *"' } : {}) } }] }
      if (pick === 2) return { step_index: idx, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: { Role: `"Worker ${idx}"` } }] }
      if (pick === 3) return { step_index: idx, type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: cur/t${rand(4)}\nTask Description: ${rand(2) ? 'Timer: 1m' : 'Cmd'} ${idx}` }
      if (pick === 4) return { step_index: idx, type: 'GENERIC', status: 'DONE', content: `Created the following subagent: {"conversationId":"sub-${rand(3)}"}` }
      if (pick === 5) return { step_index: idx, type: 'GENERIC', status: 'DONE', content: `Task "cur/t${rand(4)}" cancelled.` }
      if (pick === 6) return { step_index: idx, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nping\n</USER_REQUEST>' }
      if (pick === 7) return { step_index: idx, type: 'SYSTEM_MESSAGE', status: 'DONE', content: rand(5) === 0 ? 'All your subagents and background tasks have been stopped' : `sender=cur/t${rand(4)} finished with result: ok` }
      return { step_index: idx, type: 'PLANNER_RESPONSE', status: rand(3) === 0 ? 'RUNNING' : 'DONE', content: `Reply ${idx}` }
    }

    const steps: TranscriptStep[] = []
    for (let i = 0; i < 12; i++) steps.push(makeStep(i))
    for (let iter = 0; iter < 80; iter++) {
      const op = rand(5)
      if (op === 0 || op === 1 || steps.length < 3) {
        steps.push(makeStep(steps.length ? steps[steps.length - 1].step_index + 1 : 0))
      } else if (op === 2) {
        // Shorter list while keeping steps[0]
        steps.length = Math.max(1, rand(steps.length))
      } else if (op === 3) {
        // Replace a step object at an existing index
        const at = rand(steps.length)
        steps[at] = makeStep(steps[at].step_index)
      } else {
        // Append a manage_task(list) with truncated_fields
        const nextIdx = steps.length ? steps[steps.length - 1].step_index + 1 : 0
        steps.push({ step_index: nextIdx, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_task', args: { Action: '"list"' } }] })
        steps.push({ step_index: nextIdx + 1, type: 'GENERIC', status: 'DONE', truncated_fields: ['content'], content: 'You have 1 background task(s) currently running:\n[{"taskId":"cur/t0"' })
      }
      const wStart = rand(4)
      const fgEnd = rand(steps.length + 2)
      const fullVariant = iter % 2 === 0
        ? 'You have 1 background task(s) currently running:\n[{"taskId":"cur/t0","toolName":"run_command","description":"full-a"}]'
        : 'No background tasks are currently running'
      const readFull = (idx: number): TranscriptStep | undefined => ({ step_index: idx, type: 'GENERIC', status: 'DONE', content: fullVariant })
      const actual = analyzeAntigravityBackground(steps.slice(), wStart, fgEnd, readFull)
      const fresh = analyzeAntigravityBackground(structuredClone(steps), wStart, fgEnd, readFull)
      expect(actual).toEqual(fresh)
    }
  })

  it('prompts for guarded connector tools even in bypassPermissions and reaps stale background workers past TTL', async () => {
    const releaseTools = vi.fn()
    const f = fixture({ releaseTools, idleStopMs: 40, staleBackgroundStopMs: 120 })
    await f.provider.login(f.account.id)
    const closesAfterLogin = f.closes
    const id = await f.provider.startSession({ ...f.input, permissionMode: 'bypassPermissions' }, 'Check tools', [], [])

    // Ordinary allow_once tool in bypassPermissions is auto-approved.
    const ordinary = await f.permission({
      toolCall: { name: 'run_command', title: 'ls' },
      options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }]
    })
    expect(ordinary).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })

    // Guarded Slack/Notion write tool still requires human approval in bypassPermissions.
    let guardedResolved = false
    const guardedPromise = f.permission({
      toolCall: { name: 'mcp_slack_slack_create_conversation', title: 'Create channel' },
      options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }]
    })?.then(() => { guardedResolved = true })
    await Promise.resolve()
    expect(guardedResolved).toBe(false)
    expect(f.provider.summary(id)?.status).toBe('waiting')

    // Start a background task, finish turn, and verify staleBackgroundStopMs eventually reaps abandoned workers.
    f.update({ sessionUpdate: 'tool_call', toolCallId: 'bg-daemon', name: 'run_command', title: 'Dev server', status: 'in_progress' })
    await f.finish(id)
    await guardedPromise
    expect(f.provider.summary(id)?.background?.count).toBe(1)
    await vi.waitFor(() => expect(releaseTools).toHaveBeenCalledWith(id), { timeout: 1000 })
    expect(f.closes).toBeGreaterThan(closesAfterLogin)
    f.store.flush()
  })

  describe('several Google accounts', () => {
    const work = (f: ReturnType<typeof fixture>) => f.provider.add({ label: 'Work', letter: 'W', color: '#4285F4' })
    const accountsOf = (f: ReturnType<typeof fixture>) => f.deps.connect.mock.calls.map(call => (call as unknown[])[3])

    it('reads no quota and starts no engine before any Google account is signed in', async () => {
      const f = fixture(), second = work(f)
      expect(f.account.id).toBe(ANTIGRAVITY_ACCOUNT_ID)
      expect(second.id).toMatch(/^antigravity-[0-9a-f-]{36}$/)
      await f.provider.refreshUsage()
      expect(f.readUsage).not.toHaveBeenCalled()
      expect(f.deps.connect).not.toHaveBeenCalled()
      await expect(f.provider.startSession({ ...f.input, accountId: second.id }, 'Hello', [], [])).rejects.toThrow('Connecte ton compte Google')
      await f.provider.login(second.id)
      expect(f.readUsage.mock.calls.map(call => (call as unknown[])[1])).toEqual([second.id])
      expect(f.store.account(f.account.id)).toMatchObject({ loggedIn: false })
      f.store.flush()
    })

    it('runs each conversation on its own account and keeps sign-in and logout per account', async () => {
      const f = fixture(), second = work(f)
      await f.provider.login(f.account.id)
      await f.provider.login(second.id)
      const id = await f.provider.startSession({ ...f.input, accountId: second.id }, 'Work task', [], [])
      expect(accountsOf(f).at(-1)).toBe(second.id)
      expect(f.provider.summary(id)?.accountId).toBe(second.id)
      expect(f.provider.busyIds(second.id)).toEqual([id])
      expect(f.provider.busyIds(f.account.id)).toEqual([])
      await expect(f.provider.login(second.id)).rejects.toThrow('Arrête les conversations')
      await f.provider.login(f.account.id)
      await f.provider.logout(f.account.id)
      expect(accountsOf(f).at(-1)).toBe(f.account.id)
      expect(f.provider.busyIds(second.id)).toEqual([id])
      await f.finish(id)
      f.store.flush()
    })

    it('relaunches a conversation moved to another Google account instead of steering the old process', async () => {
      const f = fixture(), second = work(f)
      await f.provider.login(f.account.id)
      await f.provider.login(second.id)
      const id = await f.provider.startSession(f.input, 'First', [], [])
      await f.finish(id)
      const closes = f.closes
      f.store.patchSession(id, { accountId: second.id, antigravitySessionId: undefined })
      await f.provider.send(id, 'Second', [], [])
      expect(f.closes).toBeGreaterThan(closes)
      expect(accountsOf(f).at(-1)).toBe(second.id)
      expect(f.provider.busyIds(second.id)).toEqual([id])
      await f.finish(id)
      f.store.flush()
    })

    it('refuses an unsaved sign-in and a Google account already connected in Apex', async () => {
      const identities = new Map<string, { saved: boolean; email?: string }>()
      const f = fixture({ identity: accountId => identities.get(accountId) })
      const second = work(f), third = f.provider.add({ label: 'Again', letter: 'A', color: '#4285F4' })
      identities.set(second.id, { saved: true, email: 'work@example.com' })
      await f.provider.login(second.id)
      expect(f.store.account(second.id)).toMatchObject({ loggedIn: true, email: 'work@example.com' })
      identities.set(third.id, { saved: false })
      await expect(f.provider.login(third.id)).rejects.toThrow('pas enregistré')
      expect(f.store.account(third.id)).toMatchObject({ loggedIn: false, loginPending: false })
      identities.set(third.id, { saved: true, email: 'work@example.com' })
      await expect(f.provider.login(third.id)).rejects.toThrow('déjà connecté')
      // The rejected account was signed out, so a later check asks to connect it again.
      await expect(f.provider.refresh(third.id)).rejects.toThrow('Connecte ton compte Google')
      expect(f.store.account(third.id)).toMatchObject({ loggedIn: false })
      expect(f.store.account(third.id)?.email).toBeUndefined()
      await f.provider.removeAccount(third.id)
      expect(f.store.account(third.id)).toBeUndefined()
      expect(f.store.account(second.id)).toMatchObject({ loggedIn: true })
      f.store.flush()
    })

    it('refuses the original account’s Google email, signs the rejected account out, and forgets removed profiles', async () => {
      const identities = new Map<string, { saved: boolean; email?: string }>([[ANTIGRAVITY_ACCOUNT_ID, { saved: true, email: 'me@example.com' }]])
      const forget = vi.fn()
      const f = fixture({ identity: accountId => identities.get(accountId), forget })
      await f.provider.login(f.account.id)
      expect(f.store.account(f.account.id)).toMatchObject({ loggedIn: true, email: 'me@example.com' })
      const second = work(f)
      identities.set(second.id, { saved: true, email: 'me@example.com' })
      const logouts = () => f.requests.filter(([method]) => method === 'logout').length
      await expect(f.provider.login(second.id)).rejects.toThrow('déjà connecté')
      expect(logouts()).toBe(1)
      expect(f.store.account(second.id)).toMatchObject({ loggedIn: false })
      // Only the rejected additional account was signed out; the original shared sign-in is untouched.
      await f.provider.refresh(f.account.id)
      expect(logouts()).toBe(1)
      expect(f.store.account(f.account.id)).toMatchObject({ loggedIn: true, email: 'me@example.com' })
      identities.set(second.id, { saved: true, email: 'work@example.com' })
      await f.provider.login(second.id)
      await f.provider.logout(second.id)
      expect(f.store.account(second.id)?.email).toBeUndefined()
      await f.provider.removeAccount(second.id)
      expect(forget).toHaveBeenCalledWith(second.id)
      f.store.flush()
    })

    it('leaves a removed account’s conversations without an account instead of resuming them on another one', async () => {
      const f = fixture(), second = work(f)
      await f.provider.login(f.account.id)
      await f.provider.login(second.id)
      const id = await f.provider.startSession({ ...f.input, accountId: second.id }, 'Work task', [], [])
      await f.finish(id)
      const legacy = await f.provider.startSession(f.input, 'Original', [], [])
      await f.finish(legacy)
      f.store.patchSession(legacy, { accountId: undefined })
      await f.provider.removeAccount(second.id)
      expect(f.provider.summary(id)?.accountId).toBeNull()
      expect(f.provider.summary(legacy)?.accountId).toBe(f.account.id)
      const before = f.deps.connect.mock.calls.length
      await expect(f.provider.send(id, 'Again', [], [])).rejects.toThrow('Connecte ton compte Google')
      expect(f.deps.connect.mock.calls.length).toBe(before)
      f.store.flush()
    })
  })

})

describe('Antigravity transcript reader', () => {
  const setup = () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'apex-acp-reader-')); dirs.push(profileDir)
    const paths = antigravityTranscriptPaths(profileDir, 'native-1')!
    mkdirSync(join(profileDir, 'antigravity-cli', 'brain', 'native-1', '.system_generated', 'logs'), { recursive: true })
    return { paths, reader: transcriptReader(profileDir, 'native-1')! }
  }
  const line = (step: object) => JSON.stringify(step) + '\n'
  /** What the former whole-file read returned: the reader must always match it. */
  const expectWholeFile = (reader: TranscriptReader, path: string) => {
    const snap = reader.snapshot(), whole = parseTranscriptLines(readFileSync(path, 'utf8')), info = statSync(path)
    expect(snap).not.toBe('unchanged')
    expect(snap && snap !== 'unchanged' ? snap.steps : undefined).toEqual(whole)
    expect(snap && snap !== 'unchanged' ? snap.stamp : undefined).toBe(`${info.ino}:${info.size}:${info.mtimeMs}`)
    expect(reader.nextStep()).toBe(whole.length ? whole[whole.length - 1].step_index + 1 : 0)
  }
  const poll = async (reader: TranscriptReader) => { if (!await reader.refresh()) reader.readSync() }

  it('matches a whole-file parse across chunked appends cut anywhere, including inside multi-byte characters', async () => {
    const { paths, reader } = setup()
    // Cold state: nothing written, nothing read.
    expect(await reader.refresh()).toBe(false); reader.readSync()
    expect(reader.snapshot()).toBeUndefined(); expect(reader.nextStep()).toBe(0)
    let seed = 7
    const random = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n }
    const bytes = Buffer.from(Array.from({ length: 300 }, (_, i) => line({ step_index: i, type: i % 3 ? 'GENERIC' : 'PLANNER_RESPONSE', status: 'DONE',
      content: `Résumé ${i} … ✓ 🚀 ${'x'.repeat(random(200))}` })).join('') + '{"step_index":300,"type":"PLANNER_RESPONSE","status":"RUNNING"}')
    writeFileSync(paths.compact, '')
    for (let at = 0; at < bytes.length;) {
      const next = Math.min(bytes.length, at + 1 + random(900))
      appendFileSync(paths.compact, bytes.subarray(at, next)); at = next
      if (random(2)) await poll(reader); else reader.readSync()
      expectWholeFile(reader, paths.compact)
    }
    // The complete last line without its newline is provisional, then committed once, never duplicated.
    expect(reader.nextStep()).toBe(301)
    appendFileSync(paths.compact, '\n'); await poll(reader); expectWholeFile(reader, paths.compact)
    const snap = reader.snapshot(); expect(snap && snap !== 'unchanged' ? snap.steps.filter(step => step.step_index === 300) : []).toHaveLength(1)
    expect(reader.snapshot(statSync(paths.compact).ino + ':' + statSync(paths.compact).size + ':' + statSync(paths.compact).mtimeMs)).toBe('unchanged')
  })

  it('reads from the start again after truncation, another inode or an in-place rewrite, and stays exact when a sync read lands during an async one', async () => {
    const { paths, reader } = setup()
    const steps = (n: number, status = 'RUNNING') => Array.from({ length: n }, (_, i) => line({ step_index: i, type: 'GENERIC', status, content: `Step ${i}` })).join('')
    writeFileSync(paths.compact, steps(40)); reader.readSync(); expectWholeFile(reader, paths.compact)
    // Truncated and rewritten shorter on the same inode.
    writeFileSync(paths.compact, steps(5)); expect(await reader.refresh()).toBe(false); reader.readSync(); expectWholeFile(reader, paths.compact)
    // Replaced by another file.
    writeFileSync(paths.compact + '.next', steps(8)); renameSync(paths.compact + '.next', paths.compact)
    expect(await reader.refresh()).toBe(false); reader.readSync(); expectWholeFile(reader, paths.compact)
    // Rewritten in place, same length, longer: the overlap no longer matches.
    writeFileSync(paths.compact, steps(8, 'STOPPED') + steps(9).split('\n').slice(8).join('\n'))
    expect(await reader.refresh()).toBe(false); reader.readSync(); expectWholeFile(reader, paths.compact)
    // A synchronous read during an asynchronous one wins; the late async bytes are not applied twice.
    appendFileSync(paths.compact, line({ step_index: 9, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Done.' }))
    const pending = reader.refresh(); reader.readSync()
    expect(await pending).toBe(true); expectWholeFile(reader, paths.compact)
  })

  it('reads only appended bytes per poll and resolves complete steps from the full transcript index', async () => {
    const { paths, reader } = setup()
    const history = Array.from({ length: 4000 }, (_, i) => line({ step_index: i, type: 'GENERIC', status: 'DONE', content: 'History '.repeat(60) })).join('')
    writeFileSync(paths.compact, history); writeFileSync(paths.full, history); reader.readSync()
    const size = statSync(paths.compact).size, perPoll: number[] = []
    for (let i = 4000; i < 4010; i++) {
      const cut = { step_index: i, type: 'PLANNER_RESPONSE', status: 'DONE', content: `Answer ${i}`.slice(0, 6), truncated_fields: ['content'] }
      appendFileSync(paths.compact, line(cut)); appendFileSync(paths.full, line({ ...cut, content: `Answer ${i} in full`, truncated_fields: undefined }))
      const before = reader.bytesRead; await poll(reader); perPoll.push(reader.bytesRead - before)
      const snap = reader.snapshot()
      expect(snap && snap !== 'unchanged' ? snap.readFullStep(i)?.content : undefined).toBe(`Answer ${i} in full`)
    }
    // The first poll also indexes the full transcript once (cold); later polls read about the overlap plus the new lines.
    expect(size).toBeGreaterThan(2_000_000); expect(Math.max(...perPoll.slice(1))).toBeLessThan(10_000)
    // The last occurrence of a step wins, and a step missing from the full transcript stays unresolved.
    appendFileSync(paths.full, line({ step_index: 4009, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Rewritten answer' }))
    const snap = reader.snapshot()
    expect(snap && snap !== 'unchanged' ? [snap.readFullStep(4009)?.content, snap.readFullStep(5000)] : []).toEqual(['Rewritten answer', undefined])
  })

  it('polls a long live transcript by reading only appended bytes and keeps the foreground boundary and background tasks', async () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'apex-acp-long-')); dirs.push(profileDir)
    const f = fixture({ profileDir, idleStopMs: 2000, pollMs: 20 })
    await f.provider.login(f.account.id)
    const paths = antigravityTranscriptPaths(profileDir, 'native-1')!
    mkdirSync(join(profileDir, 'antigravity-cli', 'brain', 'native-1', '.system_generated', 'logs'), { recursive: true })
    writeFileSync(paths.compact, Array.from({ length: 4000 }, (_, i) => line({ step_index: i, type: i % 2 ? 'GENERIC' : 'PLANNER_RESPONSE', status: 'DONE', content: 'History '.repeat(60) })).join(''))
    const id = await f.provider.startSession({ ...f.input, permissionMode: 'bypassPermissions' }, 'Launch', [], [])
    appendFileSync(paths.compact, [
      { step_index: 4000, type: 'USER_INPUT', status: 'DONE', content: 'Launch' },
      { step_index: 4001, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"sim.py"' } }] },
      { step_index: 4002, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native-1/task-2\nTask Description: Simulation' },
      { step_index: 4003, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Launched.' }
    ].map(line).join(''))
    await f.finish(id)
    expect(f.provider.summary(id)?.background).toMatchObject({ count: 1, tasks: [{ id: 'native-1/task-2', label: 'Simulation' }] })
    const reader = (f.provider as any).sessions.get(id).transcript as TranscriptReader, before = reader.bytesRead
    appendFileSync(paths.compact, [
      { step_index: 4004, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=native-1/task-2 priority=HIGH content=Task id "native-1/task-2" finished with result: ok' },
      { step_index: 4005, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'All done.' }
    ].map(line).join(''))
    await vi.waitFor(() => expect(f.journal.read(id)).toContainEqual(expect.objectContaining({ id: 'ag:native-1:4005:text', text: 'All done.', phase: 'final' })), { timeout: 1000 })
    expect(f.provider.summary(id)?.background).toBeUndefined()
    // About the 4 KB overlap plus two lines per changed poll, instead of the 2.4 MB file; nothing while unchanged.
    expect(statSync(paths.compact).size).toBeGreaterThan(2_000_000); expect(reader.bytesRead - before).toBeLessThan(3 * 6000)
    const idle = reader.bytesRead; await new Promise(resolve => setTimeout(resolve, 100)); expect(reader.bytesRead).toBe(idle)
    expect(f.journal.read(id).filter(item => String(item.id).startsWith('ag:native-1:40')).map(item => item.id)).toEqual(['ag:native-1:4005:text'])
    await f.provider.shutdown()
  })

  it('keeps an auto-routed Google conversation on its native session during tracked recovery instead of triggering handover', async () => {
    const f = fixture()
    const secondAccount = {
      ...f.account,
      id: 'antigravity-other',
      label: 'Google 2',
      email: 'other@example.com',
      loggedIn: true,
      usage: { status: 'observed' as const, updatedAt: Date.now(), windows: [{ label: '5h', utilization: 0.05, resetsAt: Math.floor(Date.now() / 1000) + 7200 }] }
    }
    f.store.patchAccount(f.account.id, {
      usage: { status: 'observed', updatedAt: Date.now(), windows: [{ label: '5h', utilization: 0.5, resetsAt: Math.floor(Date.now() / 1000) + 7200 }] }
    })
    f.store.state.accounts.push(secondAccount)
    await f.provider.login(f.account.id)
    const id = await f.provider.startSession({ ...f.input, accountRouting: 'auto' }, 'Long task', [], [])
    let recovery!: InterruptedWork
    const engines = new Engines({
      store: f.store, journal: f.journal, antigravity: f.provider,
      accounts: { get: (accountId: string) => f.store.account(accountId), list: () => f.store.state.accounts } as never,
      codex: { owns: () => false, workingIds: () => [], busyIds: () => [] } as never,
      claude: { workingIds: () => [], busyIds: () => [] } as never,
      catalog: {} as never, changed: () => {}, emit: () => {}
    })
    const makeRecovery = () => new InterruptedWork({
      store: f.store, active: () => engines.workingConversations(), context: cid => engines.recoveryContext(cid),
      unavailable: () => undefined, changed: () => {},
      send: (cid, text, valid, interactive, key) => engines.send(cid, text, [], [], valid, false, interactive, key)
    })
    recovery = makeRecovery()
    recovery.sync()
    recovery.prepareQuit()
    await f.provider.shutdown()

    // Reopen after restart with both accounts logged in and auto routing preferring the fresher second account.
    const reopened = makeRecovery()
    const sendSpy = vi.spyOn(f.provider, 'send').mockImplementation(async (cid, _text, _img, _files, valid, receiptId) => {
      expect(valid?.()).toBe(true)
      expect(f.store.session(cid).accountId).toBe(f.account.id)
      expect(f.store.session(cid).antigravitySessionId).toBe('native-1')
      reopened.googleReceipt(cid, receiptId!, 'submitted')
      reopened.googleReceipt(cid, receiptId!, 'started')
    })
    const result = await reopened.resume([id])
    expect(result).toEqual({ started: 1, failed: 0, uncertain: 0 })
    expect(sendSpy).toHaveBeenCalledTimes(1)
    expect(f.store.session(id).antigravitySessionId).toBe('native-1')
    expect(f.store.session(id).accountId).toBe(f.account.id)
  })

  it('auto-discovers newly advertised Gemini models on boot refresh, live session setup, and forced refresh, keeping cached models on transient errors', async () => {
    const f = fixture({ modelsRefreshMs: 60_000, modelsRetryMs: 60_000 })
    const initialModels = [
      { value: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['medium', 'high'] as ('medium' | 'high')[], defaultEffort: 'high' as const },
      { value: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', efforts: ['medium', 'high'] as ('medium' | 'high')[], defaultEffort: 'high' as const }
    ]
    // Simulate an account restored from disk before any model sync has run in this process.
    f.store.patchAccount(f.account.id, { loggedIn: true, models: [...initialModels], defaultModel: 'gemini-4-neon', defaultEffort: 'high' })
    expect(f.provider.hasFreshModels(f.account.id)).toBe(false)

    // Cold/initial transient failure: keeps existing models, does not set an account error, and backs off.
    f.deps.connect.mockRejectedValueOnce(new Error('network down'))
    await f.provider.refreshUsage(f.account.id)
    expect(f.store.account(f.account.id)).toMatchObject({ loggedIn: true, models: initialModels })
    expect(f.store.account(f.account.id)?.error).toBeUndefined()
    expect(f.provider.hasFreshModels(f.account.id)).toBe(true)

    // Forced refresh (e.g. manual refresh or engine update) bypasses the cache and picks up newly advertised models.
    const withHelium = configOptions.map(opt => opt.id !== 'gemini-model' ? opt : {
      ...opt,
      options: [...opt.options, { value: 'gemini-helium', name: 'Gemini Helium' }]
    })
    f.deps.connect.mockImplementationOnce(async () => ({
      async request<T>(method: string) {
        if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } as T
        if (method === 'session/new') return { sessionId: 'probe-1', configOptions: withHelium, _meta: { antigravity: { tier: { name: 'Google AI Ultra' } } } } as T
        return {} as T
      },
      notify() {},
      close() {}
    }))
    await f.provider.refreshUsage(f.account.id, true)
    expect(f.store.account(f.account.id)?.models?.map(m => m.value)).toContain('gemini-helium')
    expect(f.provider.hasFreshModels(f.account.id)).toBe(true)

    // Starting a live session also syncs newly advertised models directly from setup without waiting for a poll.
    const withNext = withHelium.map(opt => opt.id !== 'gemini-model' ? opt : {
      ...opt,
      options: [...opt.options, { value: 'gemini-lithium', name: 'Gemini Lithium' }]
    })
    let liveHandlers: AcpHandlers = {}
    let finishPrompt!: (v: object) => void
    f.deps.connect.mockImplementationOnce(async (_cwd, callbacks) => {
      liveHandlers = callbacks
      return {
        async request<T>(method: string) {
          if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } } as T
          if (method === 'session/new') return { sessionId: 'live-1', configOptions: withNext } as T
          if (method === 'session/prompt') return new Promise<T>(resolve => { finishPrompt = v => resolve(v as T) })
          return {} as T
        },
        notify() {},
        close() {}
      }
    })
    const id = await f.provider.startSession({ ...f.input, model: 'gemini-helium' }, 'Hello', [], [])
    expect(f.store.account(f.account.id)?.models?.map(m => m.value)).toContain('gemini-lithium')

    // Live config_option_update notification also refreshes models.
    const withNext2 = withNext.map(opt => opt.id !== 'gemini-model' ? opt : {
      ...opt,
      options: [...opt.options, { value: 'gemini-beryllium', name: 'Gemini Beryllium' }]
    })
    liveHandlers.update?.({ sessionId: 'live-1', update: { sessionUpdate: 'config_option_update', configOptions: withNext2 } })
    expect(f.store.account(f.account.id)?.models?.map(m => m.value)).toContain('gemini-beryllium')

    finishPrompt({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(f.provider.summary(id)?.status).toBe('idle'))
    f.store.flush()
  })

  it('routes Google conversations up to 100% when Use full quota is on, prefers accounts under margin, handles unknown quota, and stops before paid overage', async () => {
    const f = fixture(), second = f.provider.add({ label: 'Google 2', letter: 'H', color: '#4285F4' }), secondId = second.id
    const future = Math.ceil(Date.now() / 1000) + 3600
    await f.provider.login(f.account.id)
    await f.provider.login(secondId)
    const pauses: any[] = []
    const engines = new Engines({
      store: f.store, journal: f.journal, antigravity: f.provider,
      accounts: { get: (accountId: string) => f.store.account(accountId), list: () => f.store.state.accounts } as never,
      codex: { owns: () => false, workingIds: () => [], busyIds: () => [] } as never,
      claude: { workingIds: () => [], busyIds: () => [] } as never,
      catalog: {} as never, onReservePause: input => pauses.push(input), changed: () => {}, emit: () => {}
    })

    // Unknown quota ("nothing ever read yet"): starts immediately without pausing.
    f.store.patchAccount(f.account.id, { usage: undefined })
    f.store.patchAccount(secondId, { usage: undefined })
    const coldId = await engines.start({ ...f.input, accountRouting: 'auto' }, 'Cold start', [])
    await f.finish(coldId)
    expect(pauses).toHaveLength(0)

    // Both Google accounts in 90%/95% margin with switch off -> pauses with reason 'reserve' and bilingual EN notice.
    f.store.patchPrefs({ language: 'en' })
    f.store.patchAccount(f.account.id, { usage: { status: 'observed', updatedAt: Date.now(), fiveHour: { utilization: 0.93, resetsAt: future } } })
    f.store.patchAccount(secondId, { usage: { status: 'observed', updatedAt: Date.now(), sevenDay: { utilization: 0.96, resetsAt: future + 7200 } } })
    const pausedId = await engines.start({ ...f.input, accountRouting: 'auto' }, 'Wait for quota', [])
    expect(pauses).toHaveLength(1)
    expect(pauses[0]).toMatchObject({ id: pausedId, provider: 'antigravity', reason: 'reserve' })
    expect(f.journal.read(pausedId).some(item => item.kind === 'notice' && item.text.includes('Use full quota'))).toBe(true)
    expect(engines.reserved(pausedId)).toBe(true)

    // Turning Use full quota on: reserved() clears, prefers under-margin when available, otherwise uses margin up to 100%.
    f.store.patchPrefs({ fullQuotaUntil: Date.now() + 3_600_000 })
    expect(engines.reserved(pausedId)).toBe(false)
    const sentBefore = f.requests.filter(([m]) => m === 'session/prompt').length
    await engines.send(pausedId, 'Spend remaining Google margin', [])
    await f.finish(pausedId)
    expect(f.requests.filter(([m]) => m === 'session/prompt')).toHaveLength(sentBefore + 1)

    f.store.patchAccount(secondId, { usage: { status: 'observed', updatedAt: Date.now(), fiveHour: { utilization: 0.30, resetsAt: future + 1800 } } })
    await engines.send(pausedId, 'Prefer under margin', [])
    await f.finish(pausedId)
    expect(f.store.session(pausedId).accountId).toBe(secondId)

    // Paid extra usage at 100% on both Google accounts: pauses with reason 'limit' instead of entering paid usage.
    pauses.length = 0
    f.store.patchAccount(f.account.id, { usage: { status: 'rejected', isUsingOverage: true, resetsAt: future, updatedAt: Date.now(), fiveHour: { utilization: 1, resetsAt: future } } })
    f.store.patchAccount(secondId, { usage: { status: 'rejected', isUsingOverage: true, resetsAt: future + 600, updatedAt: Date.now(), fiveHour: { utilization: 1, resetsAt: future + 600 } } })
    expect(engines.reserved(pausedId)).toBe(true)
    await engines.send(pausedId, 'Never enter paid overage', [])
    expect(pauses).toHaveLength(1)
    expect(pauses[0]).toMatchObject({ id: pausedId, provider: 'antigravity', reason: 'limit', dueAt: future * 1000 })

    // Full on both accounts with paid extra usage not seen yet: a send and a new conversation wait too.
    pauses.length = 0
    f.store.patchAccount(f.account.id, { usage: { status: 'rejected', resetsAt: future, updatedAt: Date.now(), fiveHour: { utilization: 1, resetsAt: future } } })
    f.store.patchAccount(secondId, { usage: { status: 'rejected', resetsAt: future + 600, updatedAt: Date.now(), fiveHour: { utilization: 1, resetsAt: future + 600 } } })
    const sentAtLimit = f.requests.filter(([m]) => m === 'session/prompt').length
    expect(engines.reserved(pausedId)).toBe(true)
    await engines.send(pausedId, 'Wait at 100%', [])
    const fullId = await engines.start({ ...f.input, accountRouting: 'auto' }, 'Start at 100%', [])
    expect(pauses.map(pause => [pause.id, pause.reason])).toEqual([[pausedId, 'limit'], [fullId, 'limit']])
    expect(f.requests.filter(([m]) => m === 'session/prompt')).toHaveLength(sentAtLimit)
    f.store.flush()
  })

  it('keeps following the global automatic switch after Apex moves a Google conversation to another account', async () => {
    const f = fixture(), second = f.provider.add({ label: 'Google 2', letter: 'H', color: '#4285F4' }).id, future = Math.ceil(Date.now() / 1000) + 3600
    await f.provider.login(f.account.id)
    await f.provider.login(second)
    const usage = (utilization: number) => ({ status: 'observed' as const, updatedAt: Date.now(), fiveHour: { utilization, resetsAt: future } })
    const engines = new Engines({
      store: f.store, journal: f.journal, antigravity: f.provider,
      accounts: { get: (accountId: string) => f.store.account(accountId), list: () => f.store.state.accounts } as never,
      codex: { owns: () => false, workingIds: () => [], busyIds: () => [] } as never,
      claude: { workingIds: () => [], busyIds: () => [] } as never,
      catalog: {} as never, onReservePause: () => {}, changed: () => {}, emit: () => {}
    })
    f.store.patchPrefs({ autoSwitch: true })
    const id = await engines.start(f.input, 'Start', [])
    await f.finish(id)
    expect(f.store.session(id).accountRouting).toBeUndefined()
    f.store.patchAccount(f.account.id, { usage: usage(.93) })
    f.store.patchAccount(second, { usage: usage(.1) })
    await engines.send(id, 'Moves to the second account', [])
    await f.finish(id)
    expect(f.store.session(id).accountId).toBe(second)
    expect(f.store.session(id).accountRouting).toBeUndefined()
    // It moves back by itself the same way, while an account the user picks stays the one used.
    f.store.patchAccount(f.account.id, { usage: usage(.1) })
    f.store.patchAccount(second, { usage: usage(.93) })
    await engines.send(id, 'Moves back', [])
    await f.finish(id)
    expect(f.store.session(id).accountId).toBe(f.account.id)
    await engines.update(id, { accountId: second }, false, undefined, true)
    expect(f.store.session(id)).toMatchObject({ accountId: second, accountRouting: 'manual' })
    f.store.flush()
  })

  it('restarts an idle Antigravity session with orchestrator availability instructions when it gains grouped workers', async () => {
    const { availabilityInstructions, availabilityMode } = await import('../src/shared/availability')
    let storeRef: Store
    const workspaceConfig = vi.fn(async (id: string) => {
      const mode = availabilityMode(id, { stayAvailable: storeRef.state.prefs.stayAvailable, sessions: storeRef.state.sessions })
      return antigravityWorkspace(id, { url: 'http://127.0.0.1:3412/mcp', token: 'fixture-only' }, availabilityInstructions('antigravity', mode))
    })
    const f = fixture({
      workspaceConfig,
      availabilityOf: id => availabilityMode(id, { stayAvailable: f.store.state.prefs.stayAvailable, sessions: f.store.state.sessions })
    })
    storeRef = f.store
    await f.provider.login(f.account.id)
    const id = await f.provider.startSession(f.input, 'Start', [], [])
    await f.finish(id)
    const first = await workspaceConfig.mock.results[0].value
    expect(first._meta?.antigravity.systemPrompt.append).toContain('invoke_subagent')
    expect(first._meta?.antigravity.systemPrompt.append).not.toContain('Orchestrator mode')

    // Grouping a child under this conversation upgrades it to orchestrator mode on the next turn.
    f.store.patchSession('child-worker', { coordinatorId: id })
    f.provider.syncAvailability(id)
    await f.provider.send(id, 'Coordinate workers', [], [])
    await f.finish(id)
    expect(workspaceConfig).toHaveBeenCalledTimes(2)
    const second = await workspaceConfig.mock.results[1].value
    expect(second._meta?.antigravity.systemPrompt.append).toContain('Orchestrator mode')
    expect(second._meta?.antigravity.systemPrompt.append).toContain('persistent background subagent')
  })
})
