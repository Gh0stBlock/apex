import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it,vi } from 'vitest'
import { CodexAccounts, codexUsage } from '../src/main/codexAccounts'
import { accountModel, newestAstra } from '../src/shared/accountModels'
import { CODEX_FULL_LISTING_MS, CodexSessions } from '../src/main/codexSessions'
import { CodexRejected } from '../src/main/codexRpc'
import { Engines } from '../src/main/engines'
import { Orchestration } from '../src/main/orchestration'
import { ConversationJournal } from '../src/main/journal'
import { Store } from '../src/main/store'
import { codexItem, codexPermissions } from '../src/shared/codex'
import { conversationCategory } from '../src/shared/categories'
import { handoffContext, promptWithHandoff } from '../src/shared/handoff'
import { usageLimited, type Item, type RelaisEvent } from '../src/shared/types'
import {workProgress} from '../src/shared/progress'
import {MAX_PENDING_SENDS} from '../src/shared/pendingMessages'
import type {LocalMessageFile,MessageFile} from '../src/shared/fileAttachments'

class Server extends EventEmitter {
  alive = true
  calls: { method: string; params: any }[] = []
  replies: { id: unknown; result: any }[] = []
  email = 'test@example.com'
  autoComplete = true
  startFailure = false
  turnCounter=0
  waiting=0
  activeTurn?:string
  /** Mirrors the observed official behavior: the steered input echoes with its client id. */
  steerEcho:'before'|'after'|'none'='before'
  steerFailure?:Error
  async start(): Promise<void> { if (this.startFailure) throw new Error('failed start') }
  async call(method: string, params: any = {}): Promise<any> {
    this.calls.push({ method, params })
    if (method === 'account/read') return { account: { type: 'chatgpt', email: this.email, planType: 'pro' } }
    if (method === 'model/list') return { data: [
      { model: 'gpt-test', displayName: 'GPT Test', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }, { reasoningEffort: 'ultra' }], defaultReasoningEffort: 'xhigh' },
      { model: 'hidden', hidden: true }
    ] }
    if (method === 'account/rateLimits/read') return { ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 6, resetsAt: 9999999999, windowDurationMins: 10080 } } }
    if (method === 'account/login/start') return { type: 'chatgpt', loginId: 'login-1', authUrl: 'https://auth.openai.com/authorize?test=1' }
    if (method === 'thread/list') return { data: [], nextCursor: null }
    if (method === 'thread/start') return { thread: { id: 'native-thread' } }
    if (method === 'thread/turns/list') return { data: [] }
    if (method === 'turn/start') {
      const number=++this.turnCounter,turnId=`turn-${number}`,replyId=`reply-${number}`
      this.notice('turn/started', { threadId: 'native-thread', turn: { id: turnId } })
      this.notice('item/completed', { threadId: 'native-thread',turnId, item: { id: `user-${number}`, clientId: params.clientUserMessageId, type: 'userMessage', content: params.input } })
      if (this.autoComplete) {
        this.notice('item/agentMessage/delta', { threadId: 'native-thread',turnId, itemId: replyId, delta: 'Ready' })
        this.notice('item/completed', { threadId: 'native-thread',turnId, item: { id: replyId, type: 'agentMessage', text: 'Ready' } })
        this.notice('turn/completed', { threadId: 'native-thread', turn: { id: turnId, status: 'completed', error: null } })
      } else this.activeTurn=turnId
      return { turn: { id: turnId, status: 'inProgress' } }
    }
    if (method === 'turn/steer') {
      if (this.steerFailure) throw this.steerFailure
      if (params.expectedTurnId !== this.activeTurn) throw new CodexRejected(`expected active turn id \`${params.expectedTurnId}\` but found \`${this.activeTurn ?? 'none'}\``)
      const echo=()=>{for(const step of ['item/started','item/completed'])this.notice(step,{threadId:'native-thread',turnId:this.activeTurn,item:{id:`steer-${params.clientUserMessageId}`,clientId:params.clientUserMessageId,type:'userMessage',content:params.input}})}
      if (this.steerEcho==='before') echo()
      if (this.steerEcho==='after') queueMicrotask(echo)
      return { turnId: this.activeTurn }
    }
    return {}
  }
  notice(method: string, params: any): void { this.emit('notification', { method, params }) }
  respond(id: unknown, result: any): void { this.replies.push({ id, result }) }
  reject(id: unknown, error: string): void { this.replies.push({ id, result: { error } }) }
  async stop(): Promise<void> { this.alive = false; this.emit('exit') }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const f of cleanups.splice(0)) await f() })

function setup(projectContext?:(id:string)=>string|undefined,fileContext?:(files:MessageFile[])=>Promise<LocalMessageFile[]>) {
  const dir = mkdtempSync(join(tmpdir(), 'relais-codex-'))
  const store = new Store(dir)
  const server = new Server()
  const opened: string[] = []
  const accounts = new CodexAccounts({ store, changed: () => undefined, openLogin: async (u) => { opened.push(u) }, spawn: async () => server })
  const a = accounts.create({ label: 'ChatGPT', color: '#000', letter: 'C' })
  const events: RelaisEvent[] = []
  const codex = new CodexSessions({ store, accounts, changed: () => undefined, emit: (e) => events.push(e), notify: () => undefined,projectContext,fileContext })
  cleanups.push(async () => { await codex.shutdown(); store.flush() })
  return { dir, store, server, accounts, a, opened, events, codex }
}

describe('ChatGPT accounts', () => {
  it('detaches only idle native bindings before a background engine rotation',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id);t.server.autoComplete=false
    const id=await t.codex.startSession({cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'default'},'Keep this thread',[])
    expect(t.codex.releaseIdleAccount(t.a.id)).toBe(false)
    t.server.notice('turn/completed',{threadId:'native-thread',turn:{id:'turn-1',status:'completed',error:null}})
    expect(t.codex.releaseIdleAccount(t.a.id)).toBe(true)
    const count=t.events.length;t.server.emit('exit')
    expect(t.events).toHaveLength(count)
    expect(t.store.session(id).threadId).toBe('native-thread')
  })
  it('honors No approvals for native command/file callbacks and settles an already waiting turn',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id);t.server.autoComplete=false
    const id=await t.codex.startSession({cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'default'},'Synthetic task',[])
    const request=(requestId:number,method:string)=>t.server.emit('request',{id:requestId,method,params:{threadId:'native-thread',command:'fixture command'}})
    request(90,'item/commandExecution/requestApproval');expect(t.codex.pendingRequest(id,'90')).toBeDefined()
    await t.codex.update(id,{permissionMode:'bypassPermissions'})
    expect(t.codex.pendingRequest(id,'90')).toBeUndefined();expect(t.server.replies.at(-1)).toEqual({id:90,result:{decision:'accept'}})
    const count=t.events.filter(event=>event.type==='session' && event.event.type==='permission').length
    request(91,'item/commandExecution/requestApproval');request(92,'item/fileChange/requestApproval')
    expect(t.server.replies.slice(-2)).toEqual([{id:91,result:{decision:'accept'}},{id:92,result:{decision:'accept'}}])
    expect(t.events.filter(event=>event.type==='session' && event.event.type==='permission')).toHaveLength(count)
    t.server.emit('request',{id:93,method:'item/tool/requestUserInput',params:{threadId:'native-thread',questions:[]}})
    expect(t.codex.pendingRequest(id,'93')?.toolName).toBe('AskUserQuestion')
    await t.codex.interrupt(id);request(94,'item/commandExecution/requestApproval')
    expect(t.server.replies.at(-1)).toEqual({id:94,result:{decision:'decline'}})
  })
  it('groups a delegated Codex thread before turn/start and retains its requested title',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id)
    const id='11111111-1111-4111-8111-111111111111',original=t.server.call.bind(t.server)
    t.server.call=async(method,params)=>{
      if(method==='turn/start')expect(t.store.session(id)).toMatchObject({coordinatorId:'parent',autoTitle:'Verify integration',autoTitlePending:false})
      return original(method,params)
    }
    expect(await t.codex.startSession({id,coordinatorId:'parent',autoTitle:'Verify integration',cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan'},'Check this feature',[])).toBe(id)
  })
  it('does not generate delegated work after its parent is invalidated during thread creation',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id)
    let valid=true
    const original=t.server.call.bind(t.server)
    t.server.call=async(method,params)=>{const result=await original(method,params);if(method==='thread/start')valid=false;return result}
    await expect(t.codex.startSession({coordinatorId:'parent',cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan'},'Do not send',[],[],()=>valid)).rejects.toThrow('annulé')
    expect(t.server.calls.some(call=>call.method==='turn/start')).toBe(false)
  })
  it('passes local documents to Codex and restores file cards without displaying the injected path',async()=>{
    const file={id:'11111111-1111-4111-8111-111111111111',name:'Report.pdf',size:100,mediaType:'application/pdf'}
    const t=setup(undefined,async()=>[{...file,path:'/private-cache/report.pdf'}]);await t.accounts.refresh(t.a.id)
    const id=await t.codex.startSession({cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan'},'Review',[],[file])
    expect(t.server.calls.find(call=>call.method==='turn/start')?.params.input[0].text).toContain('/private-cache/report.pdf')
    const item=(await t.codex.snapshot(id)).items.find(item=>item.kind==='user')
    expect(item).toMatchObject({text:'Review',files:[file]})
    expect(JSON.stringify(item)).not.toContain('/private-cache')
  })
  it('refreshes project notes on every native Codex turn without displaying the injected context',async()=>{
    let context='Garden version one'
    const t=setup(()=>context);await t.accounts.refresh(t.a.id)
    const id=await t.codex.startSession({cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan'},'First question',[])
    context='Garden version two';await t.codex.send(id,'Second question',[])
    const calls=t.server.calls.filter(call=>call.method==='turn/start')
    expect(calls[0].params.input[0].text).toContain('Garden version one')
    expect(calls[1].params.input[0].text).toContain('Garden version two')
    expect(calls[1].params.input[0].text).not.toContain('Garden version one')
    expect((await t.codex.snapshot(id)).items.filter(item=>item.kind==='user').map(item=>item.text)).toEqual(['First question','Second question'])
  })
  it('does not generate if automatic continuation is cancelled while the native thread is being prepared',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id)
    t.store.patchSession('cancelled',{provider:'codex',createdInRelais:true,accountId:t.a.id,cwd:t.dir,model:'gpt-test',effort:'xhigh',permissionMode:'plan'})
    let valid=true
    const original=t.server.call.bind(t.server)
    t.server.call=async(method,params)=>{const result=await original(method,params);if(method==='thread/start')valid=false;return result}
    await expect(t.codex.send('cancelled','Do not generate',[],()=>valid)).rejects.toThrow('annulé')
    expect(t.server.calls.some(call=>call.method==='turn/start')).toBe(false)
    expect((await t.codex.snapshot('cancelled')).status).toBe('idle')
  })
  it.each(['identity','thread','files'] as const)('does not dispatch Codex work when Update shuts down during %s preparation',async stage=>{
    const file={id:'11111111-1111-4111-8111-111111111111',name:'Report.pdf',size:100,mediaType:'application/pdf'}
    let finish!:()=>void,entered=false
    const wait=new Promise<void>(resolve=>{finish=resolve})
    const t=setup(undefined,async()=>{entered=true;await wait;return [{...file,path:'/private-cache/report.pdf'}]})
    await t.accounts.refresh(t.a.id)
    const original=t.server.call.bind(t.server),method=stage==='identity'?'account/read':'thread/start'
    t.server.call=async(name,params)=>{if(stage!=='files' && name===method){entered=true;await wait}return original(name,params)}
    const sending=t.codex.startSession({cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan'},'Do not dispatch',[],stage==='files'?[file]:[])
    const rejected=expect(sending).rejects.toThrow('annulé')
    await vi.waitFor(()=>expect(entered).toBe(true))
    await t.codex.shutdown();finish();await rejected
    expect(t.server.calls.some(call=>call.method==='turn/start')).toBe(false)
    await expect(t.codex.send('unused','Late follow-up')).rejects.toThrow('fermeture')
  })
  it('streams native plan progress and restores it from private metadata without replaying a task', async () => {
    const t=setup()
    await t.accounts.refresh(t.a.id)
    t.server.autoComplete=false
    const id=await t.codex.startSession({cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan'},'Synthetic plan',[])
    const notice=(turnId:string,plan:unknown[])=>t.server.notice('turn/plan/updated',{threadId:'native-thread',turnId,plan})
    notice('turn-1',[{step:'Inspect',status:'completed'},{step:'Verify',status:'inProgress'}])
    let snapshot=await t.codex.snapshot(id)
    expect(workProgress(snapshot.items)).toMatchObject({completed:1,total:2,current:'Verify'})
    expect(snapshot.items.filter(item=>item.kind==='plan')).toHaveLength(1)
    notice('not-our-turn',[{step:'Wrong turn',status:'completed'}])
    expect(workProgress((await t.codex.snapshot(id)).items)).toMatchObject({total:2})
    const runtime=(t.codex as any).runtimes.get(id)
    runtime.items=runtime.items.filter((item:Item)=>item.kind!=='plan')
    snapshot=await t.codex.snapshot(id)
    expect(workProgress(snapshot.items)).toMatchObject({completed:1,total:2})
    t.store.flush()
    expect(Object.values(new Store(t.dir).session(id).plansByPrompt!)[0]).toHaveLength(2)
    expect(t.server.calls.filter(call=>call.method==='turn/start')).toHaveLength(1)
  })
  it('offers an active Codex turn for recovery, excluding deliberate Stop', async () => {
    const t=setup()
    await t.accounts.refresh(t.a.id)
    t.server.autoComplete=false
    const id=await t.codex.startSession({cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan'},'Synthetic work',[])
    expect(t.codex.workingIds()).toEqual([id])
    await t.codex.interrupt(id)
    expect(t.codex.workingIds()).toEqual([])
  })
  it('rejects the Anthropic paid toggle before starting any Codex thread', async () => {
    const t=setup()
    await expect(t.codex.startSession({cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan',fastMode:true},'Never send',[])).rejects.toThrow('réservé')
    expect(t.server.calls).toEqual([])
  })
  it('reads PR references from safe local metadata without hydrating or resuming a thread', () => {
    const t=setup()
    t.store.patchAccount(t.a.id,{configDir:t.dir})
    t.store.patchSession('reference-only',{provider:'codex',accountId:t.a.id,threadId:'native-thread'})
    const thread={id:'native-thread',path:join(t.dir,'sessions','2026','rollout.jsonl'),preview:'https://github.com/o/r/pull/1'}
    ;(t.codex as any).threads.set(`cx:${t.a.id}:native-thread`,{accountId:t.a.id,thread,archived:false})
    expect(t.codex.referenceSource('reference-only')).toEqual({paths:[thread.path],texts:[thread.preview]})
    thread.path=join(t.dir,'..','elsewhere','private.jsonl')
    expect(t.codex.referenceSource('reference-only').paths).toEqual([])
    expect(t.server.calls).toEqual([])
  })
  it('tracks live Codex turn usage without counting earlier thread history or repeated notices', async () => {
    const t=setup()
    await t.accounts.refresh(t.a.id)
    t.server.autoComplete=false
    const id=await t.codex.startSession({cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'bypassPermissions'},'Count this turn',[])
    const notice=(total:number,last:number)=>t.server.notice('thread/tokenUsage/updated',{threadId:'native-thread',turnId:'turn-1',tokenUsage:{total:{inputTokens:total,outputTokens:100,cachedInputTokens:5000},last:{inputTokens:last,outputTokens:100,cachedInputTokens:1000}}})
    notice(11000,1000)
    notice(11000,1000)
    expect(Object.values(t.store.session(id).tokenUsageByPrompt!)[0].total).toBe(1100)
    notice(12000,1000)
    expect(Object.values(t.store.session(id).tokenUsageByPrompt!)[0].total).toBe(2100)
    expect(Object.values(t.store.session(id).tokenUsageByPrompt!)[0].byModel?.['gpt-test']).toMatchObject({input:1000,output:100,cacheRead:1000,total:2100})
    expect((await t.codex.snapshot(id)).items.find(item=>item.kind==='user')).toMatchObject({tokenUsage:{total:2100}})
    // If cumulative totals reset (e.g. compaction or reconnect), re-anchor instead of dropping usage.
    t.server.notice('turn/completed',{threadId:'native-thread',turn:{id:'turn-1',status:'completed'}})
    await t.codex.send(id,'Second turn after reset',[])
    t.server.notice('thread/tokenUsage/updated',{threadId:'native-thread',turnId:'turn-2',tokenUsage:{total:{inputTokens:500,outputTokens:50,cachedInputTokens:200},last:{inputTokens:500,outputTokens:50,cachedInputTokens:200}}})
    expect(Object.values(t.store.session(id).tokenUsageByPrompt!).at(-1)).toMatchObject({input:300,output:50,cacheRead:200,total:550,partial:true,byModel:{'gpt-test':{input:300,output:50,cacheRead:200,total:550}}})
  })
  it('records Codex turn usage even when turn/started notification is missed before tokenUsage/updated', async () => {
    const t=setup()
    await t.accounts.refresh(t.a.id)
    t.server.autoComplete=false
    const origCall=t.server.call.bind(t.server)
    t.server.call=async(method:string,params?:any)=>{
      if(method==='turn/start'){
        t.server.calls.push({method,params})
        return {turn:{id:'turn-no-started',status:'inProgress',model:'gpt-6.3-astra'}}
      }
      return origCall(method,params)
    }
    const id=await t.codex.startSession({cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'bypassPermissions'},'No turn/started',[])
    t.server.notice('thread/tokenUsage/updated',{threadId:'native-thread',turnId:'turn-no-started',tokenUsage:{total:{inputTokens:2000,outputTokens:300,cachedInputTokens:1000},last:{inputTokens:2000,outputTokens:300,cachedInputTokens:1000}}})
    expect(Object.values(t.store.session(id).tokenUsageByPrompt!)[0]).toMatchObject({
      input:1000,output:300,cacheRead:1000,total:2300,
      byModel:{'gpt-6.3-astra':{input:1000,output:300,cacheRead:1000,total:2300}}
    })
  })
  it('persists account order while retaining fresh metadata, new accounts and the default selection', () => {
    const t = setup()
    const second = t.accounts.create({ label: 'Second', letter: 'D', color: '#111' })
    const third = t.accounts.create({ label: 'Third', letter: 'E', color: '#222' })
    t.store.patchPrefs({ defaultAccountId: second.id })
    t.store.patchAccount(third.id, { subscriptionType: 'pro', email: 'latest@example.com' })
    t.store.moveAccount(third.id, t.a.id, 'before')
    t.store.flush()
    const reloaded = new Store(t.dir)
    expect(reloaded.state.accounts.map((a) => a.id)).toEqual([third.id, t.a.id, second.id])
    expect(reloaded.account(third.id)?.email).toBe('latest@example.com')
    expect(reloaded.state.prefs.defaultAccountId).toBe(second.id)
    expect(() => reloaded.moveAccount(third.id, 'removed-account', 'after')).toThrow()
    expect(reloaded.state.accounts.map((a) => a.id)).toEqual([third.id, t.a.id, second.id])
  })
  it('creates isolated CODEX_HOME profiles without copying an existing login', () => {
    const t = setup()
    const b = t.accounts.create({ label: 'Second', letter: 'D', color: '#111' })
    expect(t.a.configDir).not.toBe(b.configDir)
    expect(existsSync(join(t.a.configDir!, 'auth.json'))).toBe(false)
    expect(readFileSync(join(t.a.configDir!, 'config.toml'), 'utf8')).toContain('forced_login_method = "chatgpt"')
    expect(t.store.state.accounts.every((a) => a.provider === 'codex')).toBe(true)
  })

  it('reads account, models, supported effort and quotas without starting a turn', async () => {
    const t = setup()
    await t.accounts.refresh(t.a.id)
    const a = t.store.account(t.a.id)!
    expect(a.email).toBe('test@example.com')
    expect(a.loggedIn).toBe(true)
    expect(a.models).toHaveLength(1)
    expect(a.models![0].efforts).toEqual(['xhigh', 'ultra'])
    expect(a.usage?.sevenDay?.utilization).toBe(.06)
    expect(t.server.calls.some((c) => c.method.startsWith('turn/'))).toBe(false)
  })

  it('opens only the official OpenAI login URL, then detects completion', async () => {
    const t = setup()
    await t.accounts.login(t.a.id)
    expect(t.opened).toEqual(['https://auth.openai.com/authorize?test=1'])
    expect(t.store.account(t.a.id)?.loginPending).toBe(true)
    t.server.notice('account/login/completed', { loginId: 'login-1', success: true })
    await new Promise((r) => setTimeout(r, 5))
    expect(t.store.account(t.a.id)?.loggedIn).toBe(true)
    expect(t.store.account(t.a.id)?.loginPending).toBe(false)
  })

  it('rejects an account identity mismatch before sending any prompt', async () => {
    const t = setup()
    await t.accounts.refresh(t.a.id)
    t.server.email = 'someone-else@example.com'
    await expect(t.accounts.verifyIdentity(t.a.id)).rejects.toThrow('ne correspond plus')
    expect(t.server.calls.some((c) => c.method === 'turn/start')).toBe(false)
  })

  it('keeps profile histories when removing an account, never deletes another app home', async () => {
    const t = setup()
    const history = join(t.a.configDir!, 'sessions')
    mkdirSync(history)
    writeFileSync(join(history, 'keep.jsonl'), 'keep')
    await t.accounts.remove(t.a.id)
    expect(readFileSync(join(history, 'keep.jsonl'), 'utf8')).toBe('keep')
    expect(t.store.account(t.a.id)).toBeUndefined()
  })

  it('uses one server for concurrent operations on the same account', async () => {
    const t = setup()
    const [first, second] = await Promise.all([t.accounts.server(t.a.id), t.accounts.server(t.a.id)])
    expect(first).toBe(second)
  })

  it('adopts a prepared engine only after the account is idle, without changing its saved model',async()=>{
    const t=setup(),next=new Server();let idle=false,spawns=0
    const service=new CodexAccounts({store:t.store,changed:()=>{},openLogin:async()=>{},releaseIdle:id=>idle && id===t.a.id,spawn:async()=>++spawns===1?t.server:next})
    cleanups.push(()=>service.shutdown())
    await service.refresh(t.a.id)
    t.store.patchSession('keep-model',{accountId:t.a.id,model:'gpt-test'})
    service.engineChanged();await service.refresh(t.a.id)
    expect(spawns).toBe(1);expect(t.server.alive).toBe(true)
    idle=true;await service.refresh(t.a.id)
    expect(spawns).toBe(2);expect(t.server.alive).toBe(false)
    expect(t.store.session('keep-model').model).toBe('gpt-test')
  })

  it('refreshes the full available catalog silently, including paginated new models',async()=>{
    const t=setup(),original=t.server.call.bind(t.server)
    await t.accounts.refresh(t.a.id)
    t.store.patchSession('keep-model',{accountId:t.a.id,model:'gpt-test'})
    t.server.call=async(method,params)=>method==='model/list'?params.cursor?{data:[{model:'gpt-future',displayName:'Future model'}]}:{data:[{model:'gpt-test',isDefault:true}],nextCursor:'page-two'}:original(method,params)
    await t.accounts.refresh(t.a.id)
    expect(t.store.account(t.a.id)?.models?.map(model=>model.value)).toEqual(['gpt-test','gpt-future'])
    expect(t.store.session('keep-model').model).toBe('gpt-test');expect(t.events).toEqual([])
  })
  it('defaults a ChatGPT account to its newest Astra model',()=>{
    const models=['gpt-6.2-sol','gpt-6-astra','gpt-6.3-astra','gpt-6.2-astra'].map(value=>({value,label:value}))
    expect(newestAstra(models)).toBe('gpt-6.3-astra')
    expect(newestAstra([...models,{value:'gpt-6.10-astra'}])).toBe('gpt-6.10-astra')
    expect(newestAstra([{value:'gpt-6.2-sol'}])).toBeUndefined()
    expect(accountModel({provider:'codex',defaultModel:'gpt-6.2-astra',models} as any)).toBe('gpt-6.3-astra')
    expect(accountModel({provider:'codex',defaultModel:'gpt-6.2-sol',models:[{value:'gpt-6.2-sol',label:''}]} as any)).toBe('gpt-6.2-sol')
  })
  it('prefers available Astra across catalog pages and keeps an explicit conversation model',async()=>{
    const t=setup(),call=t.server.call.bind(t.server)
    t.store.patchSession('existing',{accountId:t.a.id,model:'gpt-test'})
    t.server.call=async(method,params)=>method==='model/list'
      ?params.cursor?{data:[{model:'gpt-6.2-astra'}]}:{data:[{model:'gpt-test',isDefault:true}],nextCursor:'next'}
      :call(method,params)
    await t.accounts.refresh(t.a.id)
    expect(t.store.account(t.a.id)?.defaultModel).toBe('gpt-6.2-astra')
    expect(t.store.session('existing').model).toBe('gpt-test')
    t.server.call=call
    await t.accounts.refresh(t.a.id)
    expect(t.store.account(t.a.id)?.defaultModel).toBe('gpt-test')
  })
  it('retains the last usable catalog if a later page fails or repeats its cursor',async()=>{
    const t=setup(),original=t.server.call.bind(t.server);await t.accounts.refresh(t.a.id)
    const previous=t.store.account(t.a.id)?.models
    t.server.call=async(method,params)=>method==='model/list'?{data:[{model:'partial'}],nextCursor:'repeated'}:original(method,params)
    await expect(t.accounts.refresh(t.a.id)).rejects.toThrow('Pagination')
    expect(t.store.account(t.a.id)?.models).toEqual(previous)
  })

  it('an old server exit cannot evict the replacement connection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relais-codex-generations-'))
    const store = new Store(dir)
    const instances: Server[] = []
    const service = new CodexAccounts({ store, changed: () => undefined, openLogin: async () => undefined, spawn: async () => {
      const server = new Server()
      server.stop = async () => { await new Promise((r) => setTimeout(r, 30)); server.alive = false; server.emit('exit') }
      instances.push(server)
      return server
    } })
    cleanups.push(async () => { await service.shutdown(); store.flush() })
    const a = service.create({ label: 'x', color: '#000', letter: 'C' })
    await service.server(a.id)
    const closing = service.close(a.id)
    const replacement = await service.server(a.id)
    await closing
    expect(await service.server(a.id)).toBe(replacement)
    expect(instances).toHaveLength(2)
  })
  it('does not adopt a replacement generation when an old server finishes spawning after close',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-codex-spawn-generation-')),store=new Store(dir),old=new Server(),replacement=new Server()
    let finish!:(server:any)=>void,calls=0
    const service=new CodexAccounts({store,changed:()=>{},openLogin:async()=>{},spawn:async()=>++calls===1?new Promise(resolve=>{finish=resolve}):replacement})
    cleanups.push(async()=>{await service.shutdown();store.flush()})
    const account=service.create({label:'Fixture',color:'#000',letter:'F'})
    const pending=service.server(account.id),rejected=expect(pending).rejects.toThrow('annulée')
    const closing=service.close(account.id)
    expect(await service.server(account.id)).toBe(replacement)
    finish(old);await rejected;await closing
    old.notice('account/rateLimits/updated',{ordinaryUsageAllowed:false,rateLimits:{primary:{usedPercent:100}}})
    expect(store.account(account.id)?.usage).toBeUndefined()
    expect(old.alive).toBe(false);expect(await service.server(account.id)).toBe(replacement)
  })
})

describe('Codex protocol and runtime', () => {
  it('loads older native pages once and retains them when refreshing the newest page',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id)
    t.store.patchSession('paged',{provider:'codex',accountId:t.a.id,threadId:'native-thread',cwd:t.dir})
    const turn=(id:string,text:string)=>({id,items:[{id,type:'agentMessage',text}]})
    const original=t.server.call.bind(t.server),pages:any[]=[]
    t.server.call=async(method,params={})=>{
      if(method!=='thread/turns/list')return original(method,params)
      pages.push(params)
      return params.cursor?{data:[turn('old','Earlier answer')],nextCursor:null}:{data:[turn('new','Latest answer')],nextCursor:'older-page'}
    }
    const [first,other]=await Promise.all([t.codex.snapshot('paged'),t.codex.snapshot('paged')])
    expect(first.items).toEqual(other.items);expect(pages).toHaveLength(1)
    expect(first.history).toMatchObject({hasMore:true,cursor:'older-page'})
    const earlier=await t.codex.snapshot('paged',{limit:1200,olderCursor:first.history!.cursor})
    expect(earlier.items.map(item=>item.id)).toEqual(['old','new']);expect(earlier.history?.hasMore).toBe(false)
    t.store.patchSession('paged',{lastActivityAt:Date.now()+2000})
    const refreshed=await t.codex.snapshot('paged',{limit:1200})
    expect(refreshed.items.map(item=>item.id)).toEqual(['old','new']);expect(refreshed.history?.hasMore).toBe(false)
    expect(pages[1]).toMatchObject({cursor:'older-page',limit:20,sortDirection:'desc',itemsView:'full'})
    expect(t.server.calls.some(call=>['thread/resume','turn/start'].includes(call.method))).toBe(false)
  })
  it('keeps live updates arriving during a native history read',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id)
    t.store.patchSession('live-history',{provider:'codex',accountId:t.a.id,threadId:'native-thread',cwd:t.dir})
    let finish!:(value:any)=>void
    const page=new Promise(resolve=>{finish=resolve}),original=t.server.call.bind(t.server)
    t.server.call=async(method,params)=>method==='thread/turns/list'?page:original(method,params)
    const loading=t.codex.snapshot('live-history');await Promise.resolve();await Promise.resolve()
    t.server.notice('item/completed',{threadId:'native-thread',item:{id:'answer',type:'agentMessage',text:'New complete answer'}})
    finish({data:[{items:[{id:'answer',type:'agentMessage',text:'Older answer'}]}],nextCursor:null})
    expect((await loading).items.find(item=>item.id==='answer')).toMatchObject({text:'New complete answer'})
  })
  it('does not let an old turn completion or delta erase the current Codex turn',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id);t.server.autoComplete=false
    const id=await t.codex.startSession({cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan'},'First',[])
    t.server.notice('turn/completed',{threadId:'native-thread',turn:{id:'turn-1',status:'completed'}})
    await t.codex.send(id,'Second')
    t.server.notice('item/agentMessage/delta',{threadId:'native-thread',turnId:'turn-2',itemId:'new-answer',delta:'Current draft'})
    t.server.notice('turn/completed',{threadId:'native-thread',turn:{id:'turn-1',status:'completed'}})
    t.server.notice('item/agentMessage/delta',{threadId:'native-thread',turnId:'turn-1',itemId:'old-answer',delta:'Stale text'})
    expect(await t.codex.snapshot(id)).toMatchObject({status:'running',draft:'Current draft'})
  })
  it('honors Stop while turn/start is in flight and sends one interrupt for the actual new turn',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id);t.server.autoComplete=false
    let release!:()=>void,entered=false;const gate=new Promise<void>(resolve=>{release=resolve}),original=t.server.call.bind(t.server)
    t.server.call=async(method,params)=>{if(method==='turn/start'){entered=true;await gate}return original(method,params)}
    const sending=t.codex.startSession({id:'11111111-1111-4111-8111-111111111111',cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan'},'Request',[])
    await vi.waitFor(()=>expect(entered).toBe(true));await t.codex.interrupt('11111111-1111-4111-8111-111111111111');release();await sending
    await vi.waitFor(()=>expect(t.server.calls.filter(call=>call.method==='turn/interrupt')).toHaveLength(1))
    expect(t.server.calls.find(call=>call.method==='turn/interrupt')?.params).toMatchObject({turnId:'turn-1'})
  })
  it('uses the supported manual policy instead of claiming Claude Auto mode on Codex',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id)
    const id=await t.codex.startSession({cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'auto'},'Request',[])
    expect(t.codex.summary(id)?.permissionMode).toBe('default');expect(t.server.calls.find(call=>call.method==='turn/start')?.params.approvalPolicy).toBe('untrusted')
  })
  it('uses settings changed during preparation and labels later changes as next-turn settings',async()=>{
    let finish!:()=>void,entered=false;const gate=new Promise<void>(resolve=>{finish=resolve}),file={id:'11111111-1111-4111-8111-111111111111',name:'File.txt',size:1,mediaType:'text/plain'}
    const t=setup(undefined,async()=>{entered=true;await gate;return[{...file,path:'/fixture/file'}]});await t.accounts.refresh(t.a.id);t.server.autoComplete=false
    const id='11111111-1111-4111-8111-111111111111',sending=t.codex.startSession({id,cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'bypassPermissions'},'Request',[],[file])
    await vi.waitFor(()=>expect(entered).toBe(true));await t.codex.update(id,{effort:'ultra',permissionMode:'default'});finish();await sending
    expect(t.server.calls.find(call=>call.method==='turn/start')?.params).toMatchObject({effort:'ultra',approvalPolicy:'untrusted'})
    await t.codex.update(id,{effort:'xhigh'});expect(t.codex.summary(id)?.pendingConfiguration).toBe(true);expect(t.server.calls.filter(call=>call.method==='turn/start')).toHaveLength(1)
  })
  it('does not pretend a received Codex turn failed when only the RPC reply is lost',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id);t.server.autoComplete=false
    const original=t.server.call.bind(t.server)
    t.server.call=async(method,params)=>{const value=await original(method,params);if(method==='turn/start')throw Error('RPC reply lost');return value}
    const id=await t.codex.startSession({cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan'},'Request',[])
    expect((await t.codex.snapshot(id)).status).toBe('running');expect(t.server.calls.filter(call=>call.method==='turn/start')).toHaveLength(1)
  })
  it('retains an uncertain Codex send after a transport failure without replaying it',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id);const original=t.server.call.bind(t.server)
    t.server.call=async(method,params)=>{if(method==='turn/start')throw Error('RPC reply unknown');return original(method,params)}
    const id='11111111-1111-4111-8111-111111111111'
    expect(await t.codex.startSession({id,cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan'},'Uncertain request',[])).toBe(id)
    expect((await t.codex.snapshot(id)).items).toMatchObject([{text:'Uncertain request',delivery:'unconfirmed'}])
    t.store.flush();expect(new Store(t.dir).session(id).outgoingMessages).toHaveLength(1)
  })
  it('lets canonical completed content win over an older partial item received during hydration',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id);t.store.patchSession('read-race',{provider:'codex',accountId:t.a.id,threadId:'native-thread',cwd:t.dir})
    let finish!:(value:any)=>void;const waiting=new Promise(resolve=>{finish=resolve}),original=t.server.call.bind(t.server)
    t.server.call=async(method,params)=>method==='thread/turns/list'?waiting:original(method,params)
    const reading=t.codex.snapshot('read-race');await Promise.resolve();await Promise.resolve()
    t.server.notice('item/completed',{threadId:'native-thread',item:{id:'answer',type:'agentMessage',phase:'commentary',text:'Partial'}})
    finish({data:[{items:[{id:'answer',type:'agentMessage',phase:'final_answer',text:'Complete native answer'}]}]})
    expect((await reading).items.find(item=>item.id==='answer')).toMatchObject({text:'Complete native answer',phase:'final'})
  })
  it('stops pagination with an explicit limit if the provider repeats its cursor',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id)
    t.store.patchSession('repeated-cursor',{provider:'codex',accountId:t.a.id,threadId:'native-thread',cwd:t.dir})
    const original=t.server.call.bind(t.server)
    t.server.call=async(method,params)=>method==='thread/turns/list'?{data:[],nextCursor:'same-page'}:original(method,params)
    const first=await t.codex.snapshot('repeated-cursor')
    expect(first.history?.hasMore).toBe(true)
    const next=await t.codex.snapshot('repeated-cursor',{olderCursor:'same-page',limit:1200})
    expect(next.history).toMatchObject({hasMore:false,limited:true});expect(next.history?.cursor).toBeUndefined()
  })
  it('reports a malformed native page instead of replacing history with an empty success',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id)
    t.store.patchSession('invalid-page',{provider:'codex',accountId:t.a.id,threadId:'native-thread',cwd:t.dir})
    const original=t.server.call.bind(t.server)
    t.server.call=async(method,params)=>method==='thread/turns/list'?{}:original(method,params)
    await expect(t.codex.snapshot('invalid-page')).rejects.toThrow('non confirmé')
  })
  it('keeps an imported Codex thread visible after pinning it', async () => {
    const t = setup()
    await t.accounts.refresh(t.a.id)
    const original = t.server.call.bind(t.server)
    t.server.call = async (method, params = {}) => method === 'thread/list'
      ? { data: params.archived ? [] : [{ id: 'imported', name: 'Imported thread', cwd: t.dir, updatedAt: 1 }], nextCursor: null }
      : original(method, params)
    await t.codex.scan()
    const id = `cx:${t.a.id}:imported`
    await t.codex.update(id, { pinned: true })
    expect(t.codex.summaries().find((s) => s.id === id)?.pinned).toBe(true)
    await t.codex.update(id, { categoryOverride: 'dev' })
    await t.codex.scan()
    expect(t.codex.summary(id)?.categoryOverride).toBe('dev')
    expect(conversationCategory(t.codex.summary(id)!)).toBe('dev')
    t.store.flush()
    expect(new Store(t.dir).session(id).categoryOverride).toBe('dev')
    await t.codex.update(id, { categoryOverride: null })
    expect(t.codex.summary(id)?.categoryOverride).toBeUndefined()
    expect(conversationCategory(t.codex.summary(id)!)).toBe('autre')
  })
  it('lists threads fully first, then stops at pages older than the last listing, and lists fully again after an error or 10 min', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const t = setup(); await t.accounts.refresh(t.a.id)
      const base = Math.floor(Date.now() / 1000), original = t.server.call.bind(t.server)
      let live = Array.from({ length: 250 }, (_, i) => ({ id: `t${i}`, name: `Thread ${i}`, cwd: t.dir, updatedAt: base - 600 - i }))
      let calls = 0, failing = false
      t.server.call = async (method, params = {}) => {
        if (method !== 'thread/list') return original(method, params)
        calls++
        if (failing) throw new Error('app-server down')
        const rows = params.archived ? [{ id: 'old', name: 'Archived', cwd: t.dir, updatedAt: base - 9000 }] : live
        const start = Number(params.cursor ?? 0)
        return { data: rows.slice(start, start + params.limit), nextCursor: start + params.limit < rows.length ? String(start + params.limit) : null }
      }
      const scan = async () => { calls = 0; const changed = await t.codex.scan(); return { changed, calls } }
      const title = (id: string) => t.codex.summary(`cx:${t.a.id}:${id}`)?.title
      expect(await scan()).toEqual({ changed: true, calls: 4 })
      expect(t.codex.summaries()).toHaveLength(251)
      expect(await scan()).toEqual({ changed: false, calls: 2 })
      vi.setSystemTime(Date.now() + 45_000)
      live = [{ ...live[5], name: 'Renamed', updatedAt: Math.floor(Date.now() / 1000) }, ...live.filter(thread => thread.id !== 't5' && thread.id !== 't249')]
      expect(await scan()).toEqual({ changed: true, calls: 2 })
      expect(title('t5')).toBe('Renamed')
      // A thread deleted elsewhere is not on a recent page: it goes at the next complete listing.
      expect(title('t249')).toBe('Thread 249')
      failing = true
      expect(await scan()).toEqual({ changed: false, calls: 1 })
      expect(t.codex.summaries()).toHaveLength(251)
      failing = false
      expect(await scan()).toEqual({ changed: true, calls: 4 })
      expect(title('t249')).toBeUndefined()
      expect(await scan()).toEqual({ changed: false, calls: 2 })
      vi.setSystemTime(Date.now() + CODEX_FULL_LISTING_MS)
      expect(await scan()).toEqual({ changed: false, calls: 4 })
    } finally { vi.useRealTimers() }
  })
  it('uses ChatGPT models, streams the reply and preserves the stable Relais id', async () => {
    const t = setup()
    await t.accounts.refresh(t.a.id)
    const id = await t.codex.startSession({ cwd: t.dir, accountId: t.a.id, model: 'gpt-test', effort: 'xhigh', permissionMode: 'bypassPermissions' }, 'hello', [])
    expect(t.store.session(id).threadId).toBe('native-thread')
    const s = await t.codex.snapshot(id)
    expect(s.status).toBe('idle') // completed notification can precede the turn/start response
    expect(s.items.map((i) => i.kind)).toEqual(['user', 'text'])
    expect(s.items.find((i) => i.kind === 'text')).toMatchObject({ text: 'Ready' })
    expect(t.server.calls.find((c) => c.method === 'turn/start')?.params.sandboxPolicy).toEqual({ type: 'dangerFullAccess' })
    expect(t.server.calls.find((c) => c.method === 'turn/start')?.params.model).toBe('gpt-test')
  })

  it('rejects Claude models and unsupported effort for a ChatGPT account', async () => {
    const t = setup()
    await t.accounts.refresh(t.a.id)
    const input = { cwd: t.dir, accountId: t.a.id, model: 'claude-opus-5-5', effort: 'xhigh' as const, permissionMode: 'bypassPermissions' as const }
    await expect(t.codex.startSession(input, 'x', [])).rejects.toThrow('modèles OpenAI')
    await expect(t.codex.startSession({ ...input, model: 'gpt-test', effort: 'low' }, 'x', [])).rejects.toThrow('niveau d’effort')
  })

  it('maps OpenAI approval decisions and user answers to the official v2 response', async () => {
    const t = setup()
    t.server.autoComplete = false
    await t.accounts.refresh(t.a.id)
    const id = await t.codex.startSession({ cwd: t.dir, accountId: t.a.id, model: 'gpt-test', effort: 'xhigh', permissionMode: 'default' }, 'x', [])
    t.server.emit('request', { id: 99, method: 'item/commandExecution/requestApproval', params: { threadId: 'native-thread', command: 'ls' } })
    expect((await t.codex.snapshot(id)).status).toBe('waiting')
    t.codex.respond(id, '99', { behavior: 'deny' })
    expect(t.server.replies.at(-1)).toEqual({ id: 99, result: { decision: 'decline' } })
    t.server.emit('request', { id: 100, method: 'item/tool/requestUserInput', params: { threadId: 'native-thread', questions: [{ id: 'format', question: 'Format?', options: [] }] } })
    t.codex.respond(id, '100', { behavior: 'allow', updatedInput: { answers: { 'Format?': 'Short' } } })
    expect(t.server.replies.at(-1)).toEqual({ id: 100, result: { answers: { format: { answers: ['Short'] } } } })
  })

  it('normalizes command failures, patches and reasoning without treating them as user messages', () => {
    expect(codexItem({ id: 'exec', type: 'commandExecution', command: 'false', status: 'failed', exitCode: 1, aggregatedOutput: 'error' })[0]).toMatchObject({ kind: 'tool', isError: true, done: true, result: 'error' })
    expect(codexItem({ id: 'patch', type: 'fileChange', changes: [{ path: 'a', diff: '+ hi' }], status: 'completed' })[0]).toMatchObject({ name: 'CodexPatch', done: true })
    expect(codexItem({ id: 'reason', type: 'reasoning', summary: ['Thinking'], content: [] })[0]).toMatchObject({ kind: 'thinking', text: 'Thinking' })
    expect(codexPermissions('plan', '/x').sandbox).toBe('read-only')
  })

  it('does not label credit-covered quota as a hard account limit', () => {
    const usage = codexUsage({ ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 100, resetsAt: 9999999999, windowDurationMins: 10080 } } })
    expect(usageLimited(usage)).toBe(false)
  })
})

describe('Same conversation across engines', () => {
  async function fallbackSetup() {
    const t=setup()
    await t.accounts.refresh(t.a.id)
    t.store.state.prefs.autoSwitch=true;t.store.state.prefs.fallbackToChatGPT=true
    const usage={status:'rejected',resetsAt:9999999999,updatedAt:1}
    for(const id of ['claude-a','claude-b']) t.store.state.accounts.push({id,kind:'cli',configDir:null,loggedIn:true,label:id,letter:'N',color:'#000',usage})
    t.store.patchSession('stable',{createdInRelais:true,accountId:'claude-a',cwd:t.dir,categoryOverride:'operation',unread:true})
    const journal=new ConversationJournal(join(t.dir,'fallback-timeline'))
    const history:Item[]=[{id:'old',kind:'user',text:'Earlier successful request'},{id:'reply',kind:'text',text:'Already completed',phase:'final'},{id:'hidden',kind:'thinking',text:'Do not transfer hidden reasoning'},{id:'failed',kind:'user',text:'Only failed request'}]
    const snapshot={id:'stable',items:history,status:'idle',pending:[],draft:null,hiddenBefore:0,limit:null}
    const claude={startSession:vi.fn(async()=>'started'),snapshot:vi.fn(async()=>snapshot),releaseSession:vi.fn(async()=>undefined),workingIds:()=>[],busyIds:()=>[],interrupt:vi.fn(async()=>undefined)}
    const catalog={summary:(id:string)=>{
      const rec=t.store.session(id)
      return rec.provider==='codex'?undefined:{id,provider:'claude',accountId:rec.accountId ?? 'claude-a',title:'Ongoing task',cwd:t.dir,pinned:false,archived:false,status:'idle',effort:'xhigh'}
    }}
    const router=new Engines({store:t.store,accounts:{get:(id:string)=>t.store.account(id),list:()=>t.store.state.accounts,codex:t.accounts} as any,claude:claude as any,codex:t.codex,catalog:catalog as any,journal,changed:()=>undefined,emit:event=>{if(event.type==='session' && event.event.type==='items' && journal.has(event.sessionId))journal.append(event.sessionId,event.event.patches)}})
    const failure={id:'stable',accountId:'claude-a',failedAccounts:new Set(['claude-a','claude-b']),prompt:{text:'Only failed request',images:[]},valid:()=>true}
    return {...t,router,claude,journal,failure,snapshot}
  }
  it('automatically hands the exhausted Claude turn to ChatGPT once, preserving history and unread state',async()=>{
    const t=await fallbackSetup()
    expect(await Promise.all([t.router.afterClaudeExhaustion(t.failure),t.router.afterClaudeExhaustion(t.failure)])).toEqual([true,true])
    expect(t.claude.releaseSession).toHaveBeenCalledTimes(1)
    expect(t.store.session('stable')).toMatchObject({provider:'codex',accountId:t.a.id,categoryOverride:'operation',unread:true})
    const sends=t.server.calls.filter(call=>call.method==='turn/start')
    expect(sends).toHaveLength(1)
    expect(sends[0].params.input[0].text).toContain('NEW USER MESSAGE:\nOnly failed request')
    expect(sends[0].params.input[0].text).toContain('do not repeat completed actions')
    expect(sends[0].params.input[0].text).not.toContain('Do not transfer hidden reasoning')
    expect(t.journal.read('stable').some(item=>item.kind==='user' && item.text==='Earlier successful request')).toBe(true)
  })
  it('loads missing ChatGPT model metadata automatically instead of requiring a Verify click',async()=>{
    const t=await fallbackSetup()
    t.store.patchAccount(t.a.id,{models:undefined})
    const before=t.server.calls.filter(call=>call.method==='model/list').length
    expect(await t.router.afterClaudeExhaustion(t.failure)).toBe(true)
    expect(t.server.calls.filter(call=>call.method==='model/list')).toHaveLength(before+1)
    expect(t.server.calls.filter(call=>call.method==='turn/start')).toHaveLength(1)
  })
  it('does not hand off while Claude can still serve, fallback is disabled or ChatGPT is unavailable',async()=>{
    const t=await fallbackSetup()
    t.store.patchAccount('claude-b',{usage:undefined})
    expect(await t.router.afterClaudeExhaustion({...t.failure,failedAccounts:new Set(['claude-a'])})).toBe(false)
    t.store.state.prefs.fallbackToChatGPT=false
    expect(await t.router.afterClaudeExhaustion(t.failure)).toBe(false)
    t.store.state.prefs.fallbackToChatGPT=true;t.store.patchAccount(t.a.id,{loggedIn:false})
    expect(await t.router.afterClaudeExhaustion(t.failure)).toBe(false)
    expect(t.claude.releaseSession).not.toHaveBeenCalled()
    expect(t.server.calls.some(call=>call.method==='turn/start')).toBe(false)
  })
  it('re-resolves auto-routed starts against latest quotas and preserves auto routing across cross-provider handover on the same thread',async()=>{
    const t=await fallbackSetup()
    const future=Math.ceil(Date.now()/1000)+3600
    t.store.patchAccount('claude-a',{usage:{status:'allowed',updatedAt:Date.now(),fiveHour:{utilization:.93,resetsAt:future},sevenDay:{utilization:.2,resetsAt:future+86400}}})
    t.store.patchAccount('claude-b',{usage:{status:'allowed',updatedAt:Date.now(),fiveHour:{utilization:.25,resetsAt:future+1800},sevenDay:{utilization:.2,resetsAt:future+86400}}})
    await t.router.start({cwd:t.dir,accountId:'claude-a',accountRouting:'auto',model:'claude-opus-5-5',effort:'xhigh',permissionMode:'bypassPermissions'},'Hello',[])
    expect(t.claude.startSession).toHaveBeenCalledWith(expect.objectContaining({accountId:'claude-b',accountRouting:'auto'}),'Hello',[],[],undefined,undefined,'typed')
    await t.router.update('stable',{accountId:t.a.id,accountRouting:'manual'},false,undefined,true)
    expect(t.store.session('stable')).toMatchObject({provider:'codex',accountId:t.a.id})
    expect(t.store.session('stable').accountRouting).toBeUndefined()
    await t.router.update('stable',{accountId:'claude-b',accountRouting:'auto'},false,undefined,true)
    expect(t.store.session('stable')).toMatchObject({provider:'claude',accountId:'claude-b',accountRouting:'auto'})
  })
  it('never loosens a plan conversation when an agent hands it over to a looser account default (self configure)',async()=>{
    for(const [source,expected] of [['organizer','plan'],[true,'bypassPermissions']] as const){
      const t=await fallbackSetup()
      t.store.state.prefs.antigravityDefaultMode='bypassPermissions';t.store.state.prefs.defaultMode='bypassPermissions'
      t.store.state.accounts.push({id:'google',provider:'antigravity',kind:'profile',configDir:'/fixture',loggedIn:true,label:'G',letter:'G',color:'#000',defaultModel:'gemini-x',models:[{value:'gemini-x',label:'Gemini'}]} as any)
      const summary=(t.router as any).deps.catalog.summary
      ;(t.router as any).deps.catalog.summary=(id:string)=>{const value=summary(id);return value && {...value,permissionMode:'plan'}}
      await t.router.update('stable',{accountId:'google'},false,undefined,source)
      expect(t.store.session('stable')).toMatchObject({provider:'antigravity',accountId:'google',permissionMode:expected})
    }
  })
  it('counts a handover as work and cancels its generation if the user stops during snapshot transfer',async()=>{
    const t=await fallbackSetup()
    let resolve!:(value:any)=>void
    t.claude.snapshot.mockImplementation(()=>new Promise(done=>{resolve=done}))
    const pending=t.router.afterClaudeExhaustion(t.failure)
    expect(t.router.busyCount()).toBe(1)
    expect(t.router.workingConversations().map(context=>context.id)).toEqual(['stable'])
    await t.router.interrupt('stable')
    resolve(t.snapshot)
    expect(await pending).toBe(false)
    expect(t.server.calls.some(call=>call.method==='turn/start')).toBe(false)
    expect(t.router.busyCount()).toBe(0)
  })
  it('does not release the old engine or create a journal when the target has no usable model',async()=>{
    const t=await fallbackSetup();t.store.patchAccount(t.a.id,{models:[],defaultModel:undefined})
    await expect(t.router.update('stable',{accountId:t.a.id})).rejects.toThrow('modèle')
    expect(t.claude.releaseSession).not.toHaveBeenCalled();expect(t.journal.has('stable')).toBe(false)
    expect(t.store.session('stable').accountId).toBe('claude-a')
  })
  it('does not turn a free-only route into a paid default during a cross-provider handover',async()=>{
    const t=await fallbackSetup(),paid={id:'paid-api',provider:'abliteration' as const,kind:'profile' as const,configDir:'/fixture',label:'API',letter:'A',color:'#000',loggedIn:true,defaultModel:'paid-model',models:[{value:'paid-model',label:'Paid'}]}
    t.store.state.accounts.push(paid);t.store.patchSession('stable',{provider:'experiential',model:'route:free'})
    ;(t.router as any).deps.catalog.summary=(id:string)=>({id,provider:'experiential',model:'route:free',accountId:'claude-a',title:'Free thread',cwd:t.dir,pinned:false,archived:false,status:'idle'})
    await expect(t.router.update('stable',{accountId:paid.id})).rejects.toThrow('gratuite')
    expect(t.claude.releaseSession).not.toHaveBeenCalled();expect(t.store.session('stable').model).toBe('route:free')
  })
  it('retains an available free-only route even when the other provider defaults to a paid model',async()=>{
    const t=await fallbackSetup(),account={id:'compatible-api',provider:'abliteration' as const,kind:'profile' as const,configDir:'/fixture',label:'API',letter:'A',color:'#000',loggedIn:true,defaultModel:'paid',models:[{value:'paid',label:'Paid'},{value:'route:free',label:'Free'}]}
    t.store.state.accounts.push(account);t.store.patchSession('stable',{provider:'experiential',model:'route:free'})
    ;(t.router as any).deps.catalog.summary=(id:string)=>({id,provider:'experiential',model:'route:free',accountId:'claude-a',title:'Free thread',cwd:t.dir,pinned:false,archived:false,status:'idle'})
    await t.router.update('stable',{accountId:account.id})
    expect(t.store.session('stable').model).toBe('route:free')
  })
  it('discards a stale native read after the conversation changes engine',async()=>{
    const t=await fallbackSetup();let finish!:(value:any)=>void
    t.claude.snapshot.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    const reading=t.router.snapshot('stable');await vi.waitFor(()=>expect(t.claude.snapshot).toHaveBeenCalledTimes(1));await t.router.update('stable',{accountId:t.a.id})
    finish({...t.snapshot,items:[{id:'stale',kind:'text',text:'Obsolete result'}]})
    expect((await reading).items.some(item=>item.id==='stale')).toBe(false)
  })
  it('merges newer native history into an existing cross-engine journal instead of freezing its old contents',async()=>{
    const t=await fallbackSetup();t.journal.seed('stable',[{id:'prior',kind:'user',text:'Prior engine'},{id:'current',kind:'user',text:'Current'}])
    t.claude.snapshot.mockResolvedValue({...t.snapshot,items:[{id:'current',kind:'user',text:'Current'},{id:'reply',kind:'text',text:'New native response',phase:'final'}]})
    expect((await t.router.snapshot('stable')).items.map(item=>item.id)).toEqual(['prior','current','reply'])
  })
  it('keeps a durable timeline and passes visible context, not hidden reasoning', () => {
    const t = setup()
    const journal = new ConversationJournal(join(t.dir, 'journal'))
    const items: Item[] = [{ id: 'u', kind: 'user', text: 'Remember 731' }, { id: 'a', kind: 'text', text: '731 noted' }, { id: 'r', kind: 'thinking', text: 'private reasoning' }]
    journal.seed('conversation', items)
    journal.append('conversation', [{ id: 'b', kind: 'text', text: 'Next engine' }])
    expect(new ConversationJournal(join(t.dir, 'journal')).read('conversation')).toHaveLength(4)
    const context = handoffContext(items, '/x', 'Claude')
    expect(context).toContain('Remember 731')
    expect(context).not.toContain('private reasoning')
    expect(promptWithHandoff('continue', context)).toContain('NEW USER MESSAGE:\ncontinue')
  })

  it('deleting from Apex retains native history and persists a tombstone instead of resurfacing on scan', async () => {
    const t = setup()
    t.store.patchSession('remove', { createdInRelais: true, cwd: t.dir, accountId: 'claude' })
    const journal = new ConversationJournal(join(t.dir, 'timeline'))
    journal.seed('remove', [{ id: 'user', kind: 'user', text: 'Private conversation' }])
    const native = join(t.dir, 'source-history.jsonl')
    writeFileSync(native, 'original native history')
    const router = new Engines({ store: t.store, accounts: {} as any, claude: { releaseSession: async () => undefined } as any,
      codex: t.codex, catalog: { summary: () => ({ id: 'remove' }) } as any, journal, changed: () => undefined, emit: () => undefined })
    await router.remove('remove')
    expect(journal.has('remove')).toBe(false)
    t.store.flush()
    expect(new Store(t.dir).session('remove').deleted).toBe(true)
    expect(readFileSync(native, 'utf8')).toBe('original native history')
    await expect(router.send('remove', 'continue', [])).rejects.toThrow('supprimée')
  })

  it('switches Claude to Codex and back without changing the Relais id or overwriting native histories', async () => {
    const t = setup()
    await t.accounts.refresh(t.a.id)
    t.store.state.accounts.push({ id: 'claude', kind: 'cli', configDir: null, loggedIn: true, label: 'Claude', letter: 'J', color: '#000' })
    t.store.patchSession('stable', { accountId: 'claude', cwd: t.dir, firstPrompt: 'Remember 731', createdInRelais: true, categoryOverride: 'operation' })
    const journal = new ConversationJournal(join(t.dir, 'timeline'))
    let released = 0
    const claude = {
      snapshot: async () => ({ id: 'stable', items: [{ id: 'u', kind: 'user', text: 'Remember 731' }], status: 'idle', pending: [], draft: null, hiddenBefore: 0, limit: null }),
      releaseSession: async () => { released++ }
    }
    const catalog = { summary: (id: string) => t.store.session(id).provider === 'codex' ? undefined : { id, provider: 'claude', accountId: 'claude', title: 'Memory', cwd: t.dir, pinned: true, archived: false, status: 'idle' } }
    const router = new Engines({ store: t.store, accounts: { get: (id: string) => t.store.account(id) } as any, claude: claude as any, codex: t.codex, catalog: catalog as any, journal, changed: () => undefined, emit: (e) => {
      if (e.type === 'session' && e.event.type === 'items') journal.append(e.sessionId, e.event.patches)
    } })
    await router.update('stable', { accountId: t.a.id })
    expect(released).toBe(1)
    expect(t.store.session('stable').provider).toBe('codex')
    expect(router.summary('stable')?.categoryOverride).toBe('operation')
    expect(t.store.session('stable').model).toBe('gpt-test')
    expect(t.store.session('stable').pinned).toBe(true)
    expect(t.store.session('stable').handoffContext).toContain('Remember 731')
    await t.codex.send('stable', 'What number?')
    const wire = t.server.calls.find((c) => c.method === 'turn/start')!.params.input[0].text
    expect(wire).toContain('Remember 731')
    expect(wire).toContain('What number?')
    const view = await t.codex.snapshot('stable')
    expect(view.items.find((i) => i.kind === 'user')).toMatchObject({ text: 'What number?' })
    await router.update('stable', { accountId: 'claude' })
    expect(t.store.session('stable').provider).toBe('claude')
    expect(t.store.session('stable').categoryOverride).toBe('operation')
    t.store.flush()
    expect(new Store(t.dir).session('stable').categoryOverride).toBe('operation')
    expect(t.store.session('stable').claudeSessionId).toMatch(/^[a-f0-9-]{36}$/)
    expect(t.store.session('stable').threadId).toBeUndefined()
    expect(t.store.session('stable').nativeSegments).toHaveLength(2)
    expect(t.server.calls.some((c) => c.method === 'thread/unsubscribe')).toBe(true)
    expect(journal.read('stable').some((i) => i.kind === 'user' && i.text === 'Remember 731')).toBe(true)
  })
  it('lets another conversation change a real engine router from Claude to Codex and back without losing context',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id)
    t.store.state.accounts.push({id:'claude',kind:'cli',configDir:null,loggedIn:true,label:'Claude',letter:'J',color:'#000'})
    t.store.patchSession('source',{accountId:'claude',cwd:t.dir,createdInRelais:true,model:'opus',effort:'high'})
    t.store.patchSession('target',{accountId:'claude',cwd:t.dir,createdInRelais:true,model:'opus',effort:'high'})
    const journal=new ConversationJournal(join(t.dir,'handoff-fixture'))
    const claude={snapshot:async()=>({id:'target',items:[{id:'u',kind:'user',text:'Remember 731'}],status:'idle',pending:[],draft:null,hiddenBefore:0,limit:null}),releaseSession:vi.fn(async()=>{}),hasPendingRequests:()=>false}
    const make=(id:string)=>{const rec=t.store.session(id);return {id,provider:'claude' as const,accountId:rec.accountId!,title:id,cwd:t.dir,model:rec.model,effort:rec.effort,permissionMode:'default' as const,pinned:false,archived:false,status:'idle' as const,source:'relais' as const,hasTranscript:true,heldElsewhere:false,lastActivityAt:10}}
    const catalog={summary:(id:string)=>t.store.session(id).provider==='codex'?undefined:make(id),summaries:()=>['source','target'].filter(id=>t.store.session(id).provider!=='codex').map(make)}
    const router=new Engines({store:t.store,accounts:{get:(id:string)=>t.store.account(id)} as any,claude:claude as any,codex:t.codex,catalog:catalog as any,journal,changed:()=>{},emit:()=>{}})
    const service=new Orchestration({store:t.store,summaries:()=>router.summaries(),snapshot:id=>router.snapshot(id),place:()=>{},start:async()=>'',hasPending:id=>router.hasPendingRequests(id),configure:(id,patch,valid)=>router.update(id,patch,false,valid),changed:()=>{}})
    const toCodex=await service.configureConversation('source',{request_id:'provider-change-1',target_id:'target',account_id:t.a.id,model:'gpt-test',effort:'xhigh'})
    expect(toCodex).toMatchObject({state:'applied',current:{provider:'codex',accountId:t.a.id,model:'gpt-test'}})
    expect(t.store.session('target').handoffContext).toContain('Remember 731')
    const back=await service.configureConversation('source',{request_id:'provider-change-2',target_id:'target',account_id:'claude',model:'sonnet',effort:'high'})
    expect(back).toMatchObject({state:'applied',current:{provider:'claude',accountId:'claude',model:'sonnet'}})
    expect(t.store.session('target').nativeSegments).toHaveLength(1)
  })
  it('does not release or switch a conversation if authorization is lost while the handover snapshot loads',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id)
    t.store.state.accounts.push({id:'claude',kind:'cli',configDir:null,loggedIn:true,label:'Claude',letter:'J',color:'#000'})
    t.store.patchSession('target',{accountId:'claude',cwd:t.dir,createdInRelais:true})
    let releaseSnapshot!:(value:any)=>void,entered=false,valid=true
    const snapshot=new Promise<any>(resolve=>{releaseSnapshot=resolve})
    const claude={snapshot:async()=>{entered=true;return snapshot},releaseSession:vi.fn(async()=>{})}
    const catalog={summary:()=>({id:'target',provider:'claude',accountId:'claude',title:'Target',cwd:t.dir,pinned:false,archived:false,status:'idle'})}
    const router=new Engines({store:t.store,accounts:{get:(id:string)=>t.store.account(id)} as any,claude:claude as any,codex:t.codex,catalog:catalog as any,journal:new ConversationJournal(join(t.dir,'cancelled-handoff')),changed:()=>{},emit:()=>{}})
    const change=router.update('target',{accountId:t.a.id},false,()=>valid)
    await vi.waitFor(()=>expect(entered).toBe(true))
    valid=false
    releaseSnapshot({id:'target',items:[],status:'idle',pending:[],draft:null,hiddenBefore:0,limit:null})
    await expect(change).rejects.toThrow('annulé')
    expect(claude.releaseSession).not.toHaveBeenCalled()
    expect(t.store.session('target').accountId).toBe('claude')
  })
})

describe('Messages sent during a ChatGPT response', () => {
  const running=async(setupFiles?:(files:MessageFile[])=>Promise<LocalMessageFile[]>)=>{
    const t=setup(undefined,setupFiles);await t.accounts.refresh(t.a.id);t.server.autoComplete=false
    const id=await t.codex.startSession({cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan'},'First request',[])
    expect(t.codex.summary(id)?.status).toBe('running');return {...t,id}
  }
  const users=async(t:Awaited<ReturnType<typeof running>>)=>(await t.codex.snapshot(t.id)).items.filter(item=>item.kind==='user')
  it.each(['idle','running'] as const)('checks older native receipts before refusing a full outbox while %s',async status=>{
    const t=await running()
    if(status==='idle')t.server.notice('turn/completed',{threadId:'native-thread',turn:{id:'turn-1',status:'completed'}})
    const pending=Array.from({length:MAX_PENDING_SENDS},(_,i)=>({kind:'user' as const,id:`saved-${i}`,text:'Same text',timestamp:i+1}))
    t.store.patchSession(t.id,{outgoingMessages:pending})
    const call=t.server.call.bind(t.server)
    t.server.call=async(method,params)=>{
      if(method!=='thread/turns/list')return call(method,params)
      const item={type:'userMessage',id:'native-id',content:[{type:'text',text:'Same text'}]}
      return params.cursor
        ? {data:[{items:[{...item,clientId:'saved-0'}]}]}
        : {data:[{items:[item]}],nextCursor:'older'}
    }
    await t.codex.send(t.id,'New request')
    expect(t.store.session(t.id).outgoingMessages?.map(item=>item.id)).toEqual(pending.slice(1).map(item=>item.id))
    expect(t.server.calls.filter(c=>['turn/start','turn/steer'].includes(c.method)).map(c=>c.method))
      .toEqual(['turn/start',status==='idle'?'turn/start':'turn/steer'])
  })
  it('preserves every uncertain send and makes no delivery when the first receipt read fails',async()=>{
    const t=await running()
    const pending=Array.from({length:MAX_PENDING_SENDS},(_,i)=>({kind:'user' as const,id:`saved-${i}`,text:'Previous',timestamp:i+1}))
    t.store.patchSession(t.id,{outgoingMessages:pending})
    const call=t.server.call.bind(t.server)
    t.server.call=async(method,params)=>{if(method==='thread/turns/list')throw Error('History unavailable');return call(method,params)}
    await expect(t.codex.send(t.id,'New request')).rejects.toThrow()
    expect(t.store.session(t.id).outgoingMessages).toEqual(pending)
    expect(t.server.calls.some(c=>c.method==='turn/steer')).toBe(false)
  })
  it.each(['before','after'] as const)('adds the message to the active turn and confirms it by its client id (echo %s the reply)',async echo=>{
    const t=await running();t.server.steerEcho=echo
    await t.codex.send(t.id,'Also check the tests')
    const steer=t.server.calls.find(call=>call.method==='turn/steer')!
    expect(steer.params).toMatchObject({threadId:'native-thread',expectedTurnId:'turn-1',input:[{type:'text',text:'Also check the tests'}]})
    expect(t.server.calls.filter(call=>call.method==='turn/start')).toHaveLength(1)
    await vi.waitFor(async()=>expect((await users(t)).at(-1)).toMatchObject({id:steer.params.clientUserMessageId,text:'Also check the tests',delivery:'sent'}))
    expect(await users(t)).toHaveLength(2);expect(t.codex.summary(t.id)?.status).toBe('running')
    expect(t.store.session(t.id).outgoingMessages).toBeUndefined()
  })
  it('starts a normal turn when Codex refuses because the turn has just ended, without a duplicate',async()=>{
    const t=await running();const original=t.server.call.bind(t.server)
    t.server.call=async(method,params)=>{if(method==='turn/steer'){t.server.notice('turn/completed',{threadId:'native-thread',turn:{id:'turn-1',status:'completed'}});t.server.activeTurn=undefined}return original(method,params)}
    await t.codex.send(t.id,'Next question')
    expect(t.server.calls.filter(call=>call.method==='turn/steer')).toHaveLength(1);expect(t.server.calls.filter(call=>call.method==='turn/start')).toHaveLength(2)
    expect((await users(t)).map(item=>item.kind==='user' && item.text)).toEqual(['First request','Next question'])
  })
  it('keeps a message unconfirmed when the steer reply is lost, and never sends it again',async()=>{
    const t=await running();t.server.steerFailure=Error('Codex ne répond pas à « turn/steer »')
    await t.codex.send(t.id,'Maybe received')
    expect((await users(t)).at(-1)).toMatchObject({text:'Maybe received',delivery:'unconfirmed'})
    expect(t.server.calls.filter(call=>['turn/steer','turn/start'].includes(call.method)).map(call=>call.method)).toEqual(['turn/start','turn/steer'])
    t.store.flush();expect(new Store(t.dir).session(t.id).outgoingMessages?.some(item=>item.text==='Maybe received')).toBe(true)
  })
  it('surfaces a refusal during a still-active turn and keeps the draft for the user',async()=>{
    const t=await running();t.server.steerFailure=new CodexRejected('input not accepted')
    vi.useFakeTimers()
    try{const sending=expect(t.codex.send(t.id,'Refused message')).rejects.toThrow('Réessaie');await vi.advanceTimersByTimeAsync(5001);await sending}
    finally{vi.useRealTimers()}
    expect((await users(t)).some(item=>item.kind==='user' && item.text==='Refused message')).toBe(false)
  })
  it('after Stop, waits for the interrupted turn to end and then starts the next message normally',async()=>{
    const t=await running()
    await t.codex.interrupt(t.id);const sending=t.codex.send(t.id,'After stop')
    await new Promise(resolve=>setTimeout(resolve,20));expect(t.server.calls.some(call=>call.method==='turn/steer')).toBe(false)
    t.server.activeTurn=undefined;t.server.notice('turn/completed',{threadId:'native-thread',turn:{id:'turn-1',status:'interrupted'}})
    await sending
    expect(t.server.calls.filter(call=>call.method==='turn/start')).toHaveLength(2);expect(t.server.calls.some(call=>call.method==='turn/steer')).toBe(false)
  })
  it('joins the turn of a first request that is still being sent',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id);t.server.autoComplete=false
    let release!:()=>void,entered=false;const gate=new Promise<void>(resolve=>{release=resolve}),original=t.server.call.bind(t.server)
    t.server.call=async(method,params)=>{if(method==='turn/start'){entered=true;await gate}return original(method,params)}
    const id='22222222-2222-4222-8222-222222222222',first=t.codex.startSession({id,cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan'},'First',[])
    await vi.waitFor(()=>expect(entered).toBe(true))
    const second=t.codex.send(id,'Second');release();await first;await second
    expect(t.server.calls.filter(call=>call.method==='turn/start')).toHaveLength(1);expect(t.server.calls.find(call=>call.method==='turn/steer')?.params.expectedTurnId).toBe('turn-1')
  })
  it('marks a steered message unconfirmed when the turn ends without recording it',async()=>{
    const t=await running();t.server.steerEcho='none'
    await t.codex.send(t.id,'Never echoed')
    expect((await users(t)).at(-1)).toMatchObject({text:'Never echoed',delivery:'queued'})
    t.server.activeTurn=undefined;t.server.notice('turn/completed',{threadId:'native-thread',turn:{id:'turn-1',status:'interrupted'}})
    await vi.waitFor(async()=>expect((await users(t)).find(item=>item.kind==='user' && item.text==='Never echoed')).toMatchObject({delivery:'unconfirmed'}))
  })
  it('includes attached files in a steered message like a normal one',async()=>{
    const file={id:'11111111-1111-4111-8111-111111111111',name:'Notes.txt',size:3,mediaType:'text/plain'}
    const t=await running(async()=>[{...file,path:'/private-cache/notes.txt'}])
    await t.codex.send(t.id,'Read this too',[],undefined,[file])
    const steer=t.server.calls.find(call=>call.method==='turn/steer')!
    expect(steer.params.input[0].text).toContain('/private-cache/notes.txt')
    expect(JSON.stringify((await users(t)).at(-1))).not.toContain('/private-cache/notes.txt')
  })
  it('coalesces streamed drafts and sends the latest one before each permission, item and turn end',async()=>{
    const t=await running(),start=t.events.length
    const kinds=()=>t.events.slice(start).flatMap(e=>e.type==='session'?[e.event.type==='draft'?`draft:${e.event.text}:${e.event.thinking}`:e.event.type]:[])
    const delta=(text:string,itemId='answer')=>t.server.notice('item/agentMessage/delta',{threadId:'native-thread',turnId:'turn-1',itemId,delta:text})
    vi.useFakeTimers()
    try{
      // Cold state: nothing streamed yet, nothing pending.
      await vi.advanceTimersByTimeAsync(200);expect(kinds()).toEqual([])
      // A 1 s reply of 1,000 deltas: about one draft per 60 ms instead of one per delta, the last one complete.
      for(let i=0;i<1000;i++){delta('x');await vi.advanceTimersByTimeAsync(1)}
      await vi.advanceTimersByTimeAsync(60)
      const drafts=kinds().filter(kind=>kind.startsWith('draft:'))
      expect(drafts.length).toBeGreaterThan(10);expect(drafts.length).toBeLessThanOrEqual(18);expect(drafts.at(-1)).toBe(`draft:${'x'.repeat(1000)}:false`)
      // A permission request sends the pending draft first.
      const before=t.events.length;t.server.notice('item/reasoning/summaryTextDelta',{threadId:'native-thread',turnId:'turn-1',delta:'.'});delta('y')
      t.server.emit('request',{id:7,method:'item/tool/requestUserInput',params:{threadId:'native-thread',questions:[]}})
      expect(kinds().slice(before-start)).toEqual([`draft:${'x'.repeat(1000)}y:false`,'status','permission'])
      t.codex.respond(t.id,'7',{behavior:'deny'})
      // The committed answer follows its last draft, then the draft is cleared, as without throttling.
      const commit=t.events.length;delta('z')
      t.server.notice('item/completed',{threadId:'native-thread',turnId:'turn-1',item:{id:'answer',type:'agentMessage',text:`${'x'.repeat(1000)}yz`}})
      expect(kinds().slice(commit-start)).toEqual([`draft:${'x'.repeat(1000)}yz:false`,'items','draft:null:false'])
      // A turn end flushes a draft still pending from the next item.
      const end=t.events.length;delta('Tail','tail-answer')
      t.server.notice('turn/completed',{threadId:'native-thread',turn:{id:'turn-1',status:'completed',error:null}})
      expect(kinds().slice(end-start,end-start+2)).toEqual(['draft:Tail:false','items'])
      expect(kinds().slice(end-start)).toContain('turn-done');expect(kinds().slice(end-start).indexOf('draft:null:false')).toBeLessThan(kinds().slice(end-start).indexOf('turn-done'))
      await vi.advanceTimersByTimeAsync(200);expect(kinds().at(-1)).not.toMatch(/^draft:Tail/)
    }finally{vi.useRealTimers()}
  })
  it('indexes Codex threads instead of scanning all sessions on every notification',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id);t.server.autoComplete=false
    // Cold state: no Codex sessions mapped yet.
    expect(t.codex.conversationOf('missing-thread')).toBeUndefined()
    for(let i=0;i<200;i++)t.store.patchSession(`other-${i}`,{provider:i%2?'codex':'claude',accountId:t.a.id,threadId:`thread-${i}`})
    const id=await t.codex.startSession({cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan'},'Index me',[])
    const entriesSpy=vi.spyOn(Object,'entries')
    try{
      const sessionScans=()=>entriesSpy.mock.calls.filter(([target])=>target===t.store.state.sessions).length
      for(let i=0;i<50;i++)t.server.notice('item/agentMessage/delta',{threadId:'native-thread',turnId:'turn-1',itemId:'a',delta:'x'})
      for(let i=0;i<10;i++)expect(t.codex.conversationOf('native-thread')).toBe(id)
      expect(sessionScans()).toBeLessThanOrEqual(1)
      // Store mutation invalidates the index and picks up the new mapping.
      t.store.patchSession('added-codex',{provider:'codex',accountId:t.a.id,threadId:'thread-added'})
      expect(t.codex.conversationOf('thread-added')).toBe('added-codex')
      expect(sessionScans()).toBeLessThanOrEqual(2)
    }finally{entriesSpy.mockRestore()}
  })
  it('evicts finished Codex runtimes beyond the cap only when safe, and preserves reopen and send',async()=>{
    const t=setup();await t.accounts.refresh(t.a.id)
    const turnsByThread=new Map<string,any[]>()
    let threadSeq=0
    const origCall=t.server.call.bind(t.server)
    t.server.call=async(method,params={})=>{
      if(method==='thread/start'){
        t.server.calls.push({method,params})
        const threadId=`thr-${++threadSeq}`
        turnsByThread.set(threadId,[])
        return {thread:{id:threadId}}
      }
      if(method==='thread/resume'){
        t.server.calls.push({method,params})
        return {thread:{id:params.threadId}}
      }
      if(method==='thread/turns/list'){
        t.server.calls.push({method,params})
        return {data:turnsByThread.get(params.threadId) ?? [],nextCursor:null}
      }
      if(method==='turn/start'){
        t.server.calls.push({method,params})
        const num=++t.server.turnCounter,turnId=`turn-${num}`,replyId=`reply-${num}`
        const userText=params.input?.find((x:any)=>x.type==='text')?.text ?? ''
        const turnItems=[
          {id:`user-${num}`,clientId:params.clientUserMessageId,type:'userMessage',content:[{type:'text',text:userText}]},
          {id:replyId,type:'agentMessage',text:`Answer ${num}`}
        ]
        if(t.server.autoComplete){
          turnsByThread.set(params.threadId,[...(turnsByThread.get(params.threadId) ?? []),{id:turnId,items:turnItems}])
        }
        t.server.notice('turn/started',{threadId:params.threadId,turn:{id:turnId}})
        t.server.notice('item/completed',{threadId:params.threadId,turnId,item:turnItems[0]})
        if(t.server.autoComplete){
          t.server.notice('item/completed',{threadId:params.threadId,turnId,item:turnItems[1]})
          t.server.notice('turn/completed',{threadId:params.threadId,turn:{id:turnId,status:'completed',error:null}})
        }else t.server.activeTurn=turnId
        return {turn:{id:turnId,status:'inProgress'}}
      }
      return origCall(method,params)
    }

    const startFinished=async(prompt:string)=>t.codex.startSession({cwd:t.dir,accountId:t.a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan'},prompt,[])
    const runtimes=(t.codex as any).runtimes as Map<string,any>

    // Protected runtimes created first (oldest in LRU): must never be evicted.
    t.server.autoComplete=false
    const keepRunning=await startFinished('Running')
    t.server.autoComplete=true

    const keepPending=await startFinished('Pending')
    runtimes.get(keepPending).pending.set('req-1',{request:{id:1},card:{requestId:'req-1',provider:'codex',toolName:'Bash',input:{}},server:t.server})

    const keepUnconfirmed=await startFinished('Unconfirmed')
    t.store.stageOutgoingMessage(keepUnconfirmed,{id:'out-1',kind:'user',text:'Pending outbox',delivery:'unconfirmed'})

    const keepLimited=await startFinished('Limited')
    runtimes.get(keepLimited).limit={accountId:t.a.id,message:'limit'}

    const keepDrafted=await startFinished('Drafted')
    runtimes.get(keepDrafted).draft='streaming...'

    // 16 clean finished threads: oldest 4 should be evicted.
    const finished:string[]=[]
    for(let i=0;i<16;i++)finished.push(await startFinished(`Clean ${i}`))

    const liveBefore=[...t.codex.liveIds()]
    for(const keep of [keepRunning,keepPending,keepUnconfirmed,keepLimited,keepDrafted]){
      expect(liveBefore,`should keep ${keep}`).toContain(keep)
    }
    expect(liveBefore).not.toContain(finished[0])
    expect(liveBefore).not.toContain(finished[1])
    expect(liveBefore).not.toContain(finished[2])
    expect(liveBefore).not.toContain(finished[3])
    expect(liveBefore).toContain(finished[15])

    // Opening finished[0] again after eviction restores the same user + assistant items from thread/turns/list.
    const reopened=await t.codex.snapshot(finished[0])
    expect(reopened.items.filter(item=>item.kind==='user').map(item=>item.text)).toContain('Clean 0')
    expect(reopened.items.some(item=>item.kind==='text' && item.text.startsWith('Answer '))).toBe(true)

    // Sending to finished[1] (still evicted) resumes the thread and sends cleanly.
    expect([...t.codex.liveIds()]).not.toContain(finished[1])
    const resumeBefore=t.server.calls.filter(c=>c.method==='thread/resume').length
    await t.codex.send(finished[1],'Follow up after eviction')
    expect(t.server.calls.filter(c=>c.method==='thread/resume').length).toBe(resumeBefore+1)
    expect((await t.codex.snapshot(finished[1])).items.filter(item=>item.kind==='user').map(item=>item.text)).toContain('Follow up after eviction')
  })

  it('stops an idle codex app-server 30 minutes after a turn and preserves threads, logins, approvals and limits',async()=>{
    vi.useFakeTimers()
    try{
      const dir=mkdtempSync(join(tmpdir(),'relais-codex-reap-'))
      const store=new Store(dir)
      const servers:Server[]=[]
      let codex!:CodexSessions
      const accounts=new CodexAccounts({
        store,
        changed:()=>undefined,
        openLogin:async()=>undefined,
        spawn:async()=>{const s=new Server();s.turnCounter=servers.length*100;servers.push(s);return s},
        releaseIdle:id=>codex.releaseIdleAccount(id)
      })
      const a=accounts.create({label:'ChatGPT',color:'#000',letter:'C'})
      const events:RelaisEvent[]=[]
      codex=new CodexSessions({store,accounts,changed:()=>undefined,emit:e=>events.push(e),notify:()=>undefined})
      cleanups.push(async()=>{await codex.shutdown();store.flush()})

      // Cold server that never ran a turn (only refresh + scan) is never stopped even after 60 minutes.
      await accounts.refresh(a.id)
      await codex.scan()
      expect(servers).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(60*60*1000)
      expect(servers[0].alive).toBe(true)

      // After running a turn, server stays alive for 29 min even across periodic scans, then stops at 30 min.
      const id=await codex.startSession({cwd:dir,accountId:a.id,model:'gpt-test',effort:'xhigh',permissionMode:'plan'},'First turn',[])
      await vi.advanceTimersByTimeAsync(29*60*1000)
      await codex.scan()
      expect(servers[0].alive).toBe(true)
      const noticesBefore=events.filter(e=>e.type==='session' && e.event.type==='items' && e.event.patches.some(p=>p.kind==='notice')).length
      await vi.advanceTimersByTimeAsync(2*60*1000)
      expect(servers[0].alive).toBe(false)
      const noticesAfter=events.filter(e=>e.type==='session' && e.event.type==='items' && e.event.patches.some(p=>p.kind==='notice')).length
      expect(noticesAfter).toBe(noticesBefore)

      // Next send starts a fresh app-server, resumes the thread and completes.
      await codex.send(id,'Second turn on fresh server')
      expect(servers).toHaveLength(2)
      expect(servers[1].alive).toBe(true)
      expect(servers[1].calls.some(c=>c.method==='thread/resume' && c.params.threadId==='native-thread')).toBe(true)

      // A command left running by a finished turn (a dev server) dies with the server: it stays until the command ends.
      servers[1].notice('item/started',{threadId:'native-thread',turnId:'old',item:{type:'commandExecution',id:'dev',command:'npm run dev',status:'inProgress'}})
      await vi.advanceTimersByTimeAsync(90*60*1000)
      expect(servers[1].alive).toBe(true)
      servers[1].notice('item/completed',{threadId:'native-thread',turnId:'old',item:{type:'commandExecution',id:'dev',command:'npm run dev',status:'completed'}})
      await vi.advanceTimersByTimeAsync(29*60*1000)
      expect(servers[1].alive).toBe(true)

      // Nor does it stop while the history of a conversation is being read.
      store.patchSession('reading',{provider:'codex',accountId:a.id,threadId:'reading-thread',cwd:dir})
      const call=servers[1].call.bind(servers[1])
      let answer!:(page:any)=>void,asked!:()=>void
      const page=new Promise<any>(resolve=>{answer=resolve}),started=new Promise<void>(resolve=>{asked=resolve})
      servers[1].call=async(method:string,params:any)=>{if(method!=='thread/turns/list' || params?.threadId!=='reading-thread')return call(method,params);asked();return page}
      const reading=codex.snapshot('reading');await started
      await vi.advanceTimersByTimeAsync(5*60*1000)
      expect(servers[1].alive).toBe(true)
      answer({data:[]});await reading;servers[1].call=call

      // Nor while any other answer is expected: a copy, a list.
      servers[1].waiting=1
      await vi.advanceTimersByTimeAsync(5*60*1000)
      expect(servers[1].alive).toBe(true)
      servers[1].waiting=0
      servers[1].notice('item/completed',{threadId:'native-thread',turnId:'old',item:{type:'commandExecution',id:'last',command:'true',status:'completed'}})

      // Active turn + pending approval lasting >30 min must NOT stop the server.
      servers[1].autoComplete=false
      await codex.send(id,'Long running turn')
      servers[1].emit('request',{id:77,method:'item/commandExecution/requestApproval',params:{threadId:'native-thread',command:'echo hi'}})
      await vi.advanceTimersByTimeAsync(45*60*1000)
      expect(servers[1].alive).toBe(true)
      codex.respond(id,'77',{behavior:'allow'})
      servers[1].notice('turn/completed',{threadId:'native-thread',turn:{id:servers[1].activeTurn!,status:'failed',error:{message:'Quota limit',codexErrorInfo:'rateLimitExceeded'}}})
      // Server stays alive for 29 min after turn completion, and preserves r.limit + account.usage across stop.
      await vi.advanceTimersByTimeAsync(29*60*1000)
      expect(servers[1].alive).toBe(true)

      // Login in progress prevents stopping the server at 30 min.
      await accounts.login(a.id)
      await vi.advanceTimersByTimeAsync(5*60*1000)
      expect(servers[1].alive).toBe(true)
      await accounts.cancelLogin(a.id)

      // Once login is cancelled and idle >=30 min, server stops while keeping limit & account usage intact.
      await vi.advanceTimersByTimeAsync(2*60*1000)
      expect(servers[1].alive).toBe(false)
      expect((await codex.snapshot(id)).limit).toMatchObject({accountId:a.id,message:'Quota limit'})
      expect(store.account(a.id)?.usage?.windows?.length).toBeGreaterThan(0)
    }finally{vi.useRealTimers()}
  })

  it('does not let an older refresh clear a newer in-flight refresh entry from CodexAccounts',async()=>{
    const t=setup()
    let finishFirst!:()=>void
    const firstGate=new Promise<void>(resolve=>{finishFirst=resolve})
    let calls=0
    const origCall=t.server.call.bind(t.server)
    t.server.call=async(method,params={})=>{
      if(method==='account/read' && ++calls===1)await firstGate
      return origCall(method,params)
    }
    const first=t.accounts.refresh(t.a.id)
    const refreshes=(t.accounts as any).refreshes as Map<string,Promise<void>>
    const replacement=new Promise<void>(()=>undefined)
    refreshes.set(t.a.id,replacement)
    finishFirst()
    await first
    expect(refreshes.get(t.a.id)).toBe(replacement)
  })

  it('passes -c analytics.enabled=false to codex app-server only when silenceEngineTelemetry is on',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'relais-codex-tel-'))
    const argvLog=join(dir,'argv.jsonl')
    const script=join(dir,'fake-codex.mjs')
    writeFileSync(script,`
      import { appendFileSync } from 'node:fs'
      appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + '\\n')
      let buf=''
      process.stdin.setEncoding('utf8')
      process.stdin.on('data',c=>{
        buf+=c
        let i
        while((i=buf.indexOf('\\n'))>=0){
          const line=buf.slice(0,i);buf=buf.slice(i+1)
          const msg=JSON.parse(line)
          if(msg.method==='initialize')process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{}}) + '\\n')
        }
      })
    `)
    const bin=join(dir,'codex')
    writeFileSync(bin,`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,{mode:0o755})
    const store=new Store(dir)
    let silenced=false
    const accounts=new CodexAccounts({
      store,
      changed:()=>undefined,
      openLogin:async()=>undefined,
      resolveBin:async()=>bin,
      silenceTelemetry:()=>silenced
    })
    const a=accounts.create({label:'ChatGPT',color:'#000',letter:'C'})
    try{
      // Default / switch off: analytics.enabled=false is NOT passed.
      await accounts.server(a.id)
      await accounts.close(a.id)
      // Switch on: -c analytics.enabled=false IS passed alongside the other -c options.
      silenced=true
      await accounts.server(a.id)
      await accounts.close(a.id)
      const calls=readFileSync(argvLog,'utf8').trim().split('\n').map(line=>JSON.parse(line) as string[])
      expect(calls).toHaveLength(2)
      expect(calls[0]).toContain('app-server')
      expect(calls[0]).not.toContain('analytics.enabled=false')
      const idx=calls[1].indexOf('analytics.enabled=false')
      expect(idx).toBeGreaterThan(0)
      expect(calls[1][idx-1]).toBe('-c')
    }finally{await accounts.shutdown();store.flush()}
  })
})
