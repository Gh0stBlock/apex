import { Engines } from '../src/main/engines'
import { EventEmitter } from 'node:events'
import { appendFileSync,mkdtempSync,renameSync,statSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it,vi } from 'vitest'
import type { SpawnSpec } from '../src/main/claudeProcess'
import type { RelaisEvent, SessionSummary } from '../src/shared/types'
import type {LocalMessageFile,MessageFile} from '../src/shared/fileAttachments'
import {experientialModels} from '../src/shared/experiential'
import {experientialCatalog,experientialGrants,EXP_MODEL,EXP_KEY} from './experientialFixture'

/** Stands in for a claude process: records what Relais writes, lets the test play what claude says. */
class FakeProc extends EventEmitter {
  autoEcho=true
  sent: string[] = []
  requests: { subtype: string; extra: Record<string, unknown> }[] = []
  alive = false
  stopRequested = false
  pid = Math.floor(Math.random() * 100000)
  stderr = ''
  static nextInitDelay = 0
  initDelay = FakeProc.nextInitDelay
  fastMode: boolean
  fastBlocked?: string
  failFastReads = false
  constructor(readonly spec: SpawnSpec) {
    super()
    this.fastMode=spec.settings?.fastMode===true
  }
  get usable(): boolean {
    return this.alive && !this.stopRequested
  }
  get stopping(): boolean {
    return this.stopRequested
  }
  start(): void {
    this.alive = true
  }
  async request(subtype: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (!this.usable) throw new Error('not running')
    this.requests.push({ subtype, extra })
    if (subtype === 'initialize' && this.initDelay) await new Promise((r) => setTimeout(r, this.initDelay))
    if(subtype==='apply_flag_settings' && 'fastMode' in (extra.settings as any)) this.fastMode=(extra.settings as any).fastMode===true
    if(subtype==='initialize') {
      if(this.failFastReads) throw Error('Metadata response lost')
      return {fast_mode_state:this.fastMode && !this.fastBlocked?'on':'off',...(!this.fastMode?{fast_mode_disabled_reason:'sdk_opt_in_required'}:this.fastBlocked?{fast_mode_disabled_reason:this.fastBlocked}:{})}
    }
    return {}
  }
  responses:{id:string;value:any}[]=[]
  respond(id:string,value:any): void {this.responses.push({id,value})}
  respondError(): void {}
  /** For each message: whether the CLI was told not to suggest the next one. */
  skipped:boolean[]=[]
  now: string[] = []
  ids: string[] = []
  sendUser(content: unknown,uuid:string,skipSuggestion=false,now=false): boolean {
    if (!this.usable) return false
    this.ids.push(uuid)
    if(now)this.now.push(String(content))
    this.skipped.push(skipSuggestion)
    this.sent.push(typeof content === 'string' ? content : JSON.stringify(content))
    if(this.autoEcho)this.say({type:'user',uuid,message:{role:'user',content}})
    return true
  }
  stop(): Promise<void> {
    this.stopRequested = true
    return new Promise((resolve) =>
      setTimeout(() => {
        this.alive = false
        this.emit('exit', { code: 0, signal: null, stderr: '' })
        resolve()
      }, 30)
    )
  }
  kill(): void {
    this.stopRequested = true
    this.alive = false
    this.emit('exit', { code: null, signal: 'SIGTERM', stderr: '' })
  }
  say(m: Record<string, unknown>): void {
    this.emit('message', m)
  }
}

const tick = (ms = 80): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'relais-sm-'))
  process.env.RELAIS_DATA_DIR = dir
  const { Store } = await import('../src/main/store')
  const { Accounts } = await import('../src/main/accounts')
  const { SessionManager } = await import('../src/main/sessions')
  const store = new Store(dir)
  store.state.accounts = [
    { id: 'a', label: 'A', letter: 'A', color: '#000', kind: 'cli', configDir: null, loggedIn: true },
    { id: 'b', label: 'B', letter: 'B', color: '#111', kind: 'cli', configDir: null, loggedIn: true }
  ]
  store.state.prefs.defaultAccountId = 'a'
  const accounts = new Accounts(store, () => undefined)
  accounts.refreshUsage = async () => undefined // no real claude in tests
  const procs: FakeProc[] = []
  const events: RelaisEvent[] = []
  let projectContext:string|undefined
  let fileContext:((files:MessageFile[])=>Promise<LocalMessageFile[]>)|undefined
  let transcript = false
  const catalog = {
    summary: (id: string): SessionSummary | undefined => {
      const rec = store.state.sessions[id]
      if (!rec) return undefined
      return {
        id,
        provider:rec.provider,
        title: 't',
        cwd: dir,
        accountId: rec.accountId ?? 'a',
        model: rec.model ?? 'claude-opus-5-5',
        effort: rec.effort ?? 'xhigh',
        permissionMode: rec.permissionMode ?? 'bypassPermissions',
        fastMode:rec.fastMode===true,
        pinned: false,
        archived: false,
        lastActivityAt: 0,
        source: 'relais',
        hasTranscript: transcript,
        status: 'idle',
        heldElsewhere: false
      }
    },
    transcriptPath: () => (transcript ? join(dir, 'x.jsonl') : undefined)
  }
  const holders=vi.fn(async(_own:Set<number>,_maxAgeMs?:number)=>new Map<string,{pid:number}>())
  const notes:{title:string,body:string,id:string,kind:string}[]=[];let notifyOn=false
  const sm = new SessionManager({
    fileContext:files=>fileContext?fileContext(files):Promise.reject(Error('Not configured')),
    projectContext:()=>projectContext,
    store,
    accounts,
    catalog,
    emit: (e) => events.push(e),
    catalogChanged: () => undefined,
    notify: (title, body, id, kind) => {notes.push({title,body,id,kind})},
    shouldNotify: () => notifyOn,
    spawn: (spec) => {
      const p = new FakeProc(spec)
      procs.push(p)
      transcript = true // the CLI writes the transcript on its first message
      return p as never
    },
    resolveBin: async () => '/usr/bin/true',
    envFor: async () => ({}),
    holders
  })
  store.patchSession('s1', { createdInRelais: true, accountId: 'a' })
  const status = (): string | undefined =>
    [...events].reverse().find((e) => e.type === 'session' && e.event.type === 'status')?.type === 'session'
      ? ((events.filter((e) => e.type === 'session' && e.event.type === 'status').pop() as any).event.status as string)
      : undefined
  return { dir, store, accounts, catalog, sm, procs, events, holders,status,notes,setNotify:(on:boolean)=>{notifyOn=on},setProjectContext:(value:string|undefined)=>{projectContext=value},setFileContext:(value:(files:MessageFile[])=>Promise<LocalMessageFile[]>)=>{fileContext=value} }
}

const ok = { type: 'result', subtype: 'success', is_error: false, result: 'fini', queued_turn_count: 0 }
const limitMsg = {
  type: 'assistant',
  uuid: 'l1',
  error: 'rate_limit',
  message: { id: 'x', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your session limit" }] }
}
const limitResult = { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: "You've hit your session limit", terminal_reason: 'api_error', queued_turn_count: 0 }

describe('SessionManager', () => {
  let t: Awaited<ReturnType<typeof setup>>
  beforeEach(async () => {
    t = await setup()
  })
  describe('suggested replies',()=>{
    const say=(suggestion:unknown)=>t.procs.at(-1)!.say({type:'prompt_suggestion',suggestion})
    const shown=async()=>{writeFileSync(join(t.store.dir,'x.jsonl'),'');return (await t.sm.snapshot('s1')).suggestion}
    const byUser=(text:string)=>t.sm.send('s1',text,[],false,[],undefined,undefined,true)
    it('asks the engine only for what the user wrote',async()=>{
      expect(await shown()).toBeUndefined() // nothing ever ran here
      await byUser('Mine')
      expect(t.procs[0].spec.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION).toBe('true')
      expect(t.procs[0].requests[0]).toEqual({subtype:'initialize',extra:{promptSuggestions:true}})
      t.procs[0].say(ok)
      await t.sm.send('s1','From an agent or a routine')
      expect(t.procs[0].skipped).toEqual([false,true])
      const input={cwd:t.store.dir,accountId:'a',model:'claude-opus-5-5',effort:'xhigh' as const,permissionMode:'default' as const}
      await t.sm.startSession({...input,byUser:true},'Mine',[]);expect(t.procs.at(-1)!.skipped).toEqual([false])
      await t.sm.startSession(input,'Worker task',[]);expect(t.procs.at(-1)!.skipped).toEqual([true])
    })
    it('shows it when the turn is over, and drops it as soon as the conversation moves on',async()=>{
      await byUser('Go')
      say('too early');expect(await shown()).toBeUndefined()
      t.procs[0].say(ok);say(' run the\n tests \u2014 all ')
      expect(await shown()).toBe('run the tests - all')
      expect(t.events.at(-1)).toMatchObject({event:{type:'suggestion',text:'run the tests - all'}})
      await t.sm.send('s1','Something else')
      expect(await shown()).toBeUndefined()
      expect(t.events.filter(e=>e.type==='session' && e.event.type==='suggestion').at(-1)).toMatchObject({event:{text:null}})
      t.procs[0].say(ok);say('again');t.procs[0].say({type:'system',subtype:'status',status:'requesting'}) // woken by background work
      expect(await shown()).toBeUndefined()
    })
    it('ignores anything that is not a short reply',async()=>{
      await byUser('Go');t.procs[0].say(ok)
      for(const bad of ['x'.repeat(301),'  ',null,{text:'no'}]){say(bad);expect(await shown()).toBeUndefined()}
    })
    it('spends nothing when turned off or when the quota is almost used up',async()=>{
      t.store.state.accounts[0].usage={status:'allowed',updatedAt:Date.now(),sevenDay:{utilization:0.97,resetsAt:Math.ceil(Date.now()/1000)+3600}}
      await byUser('Go');expect(t.procs[0].skipped).toEqual([true])
      t.procs[0].say(ok);t.store.state.accounts[0].usage=undefined
      t.store.patchPrefs({promptSuggestions:false});await byUser('Off');expect(t.procs[0].skipped).toEqual([true,true])
      const input={cwd:t.store.dir,accountId:'b',model:'claude-opus-5-5',effort:'xhigh' as const,permissionMode:'default' as const,byUser:true}
      await t.sm.startSession(input,'Off from the start',[])
      expect(t.procs.at(-1)!.spec.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION).toBeUndefined()
      expect(t.procs.at(-1)!.requests[0].extra).toEqual({})
    })
  })
  it('notifies a question, an approval, the end and a failure of a turn in a few words',async()=>{
    t.setNotify(true)
    const id=await t.sm.startSession({cwd:t.store.dir,accountId:'a',model:'claude-opus-5-5',effort:'xhigh',permissionMode:'default'},'Task',[])
    const proc=t.procs[0]
    proc.say({type:'control_request',request_id:'q',request:{subtype:'can_use_tool',tool_name:'AskUserQuestion',input:{questions:[{question:'Quelle branche ?',header:'Branche',options:[]}]}}})
    proc.say({type:'control_request',request_id:'w',request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'git push origin secret-branch'}}})
    t.sm.respond(id,'q',{behavior:'deny'});t.sm.respond(id,'w',{behavior:'deny'})
    proc.say({...ok,result:'**PR ouverte.** Les checks passent.'})
    proc.say({type:'result',subtype:'error_max_turns',is_error:true,queued_turn_count:0})
    expect(t.notes.map(n=>n.body)).toEqual(['Question : Quelle branche ?','Accord demandé : commande git','Terminé : PR ouverte.','Erreur : nombre maximal de tours atteint'])
    expect(new Set(t.notes.map(n=>n.id))).toEqual(new Set([id]))
    await t.sm.shutdown();t.store.flush()
  })
  it('notifies an API failure without repeating its message in the conversation, and never a limit it handles itself',async()=>{
    t.setNotify(true);await t.sm.send('s1','Work')
    t.procs[0].say({...ok,is_error:true,api_error_status:503,terminal_reason:'api_error',result:'Service overloaded'})
    expect(t.notes.map(n=>n.body)).toEqual(['Erreur : Service overloaded'])
    expect(JSON.stringify(t.events)).not.toContain('Service overloaded')
    await t.sm.send('s1','Again');t.procs[0].say(limitMsg);t.procs[0].say(limitResult)
    expect(t.notes).toHaveLength(1)
    await t.sm.shutdown();t.store.flush()
  })
  it('lists everything a conversation waits for, oldest first, and nothing for another one',async()=>{
    t.store.patchSession('s1',{permissionMode:'default'});await t.sm.send('s1','Work')
    for(const id of ['one','two'])t.procs[0].say({type:'control_request',request_id:id,request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:id}}})
    expect(t.sm.pendingRequests('s1').map(req=>req.requestId)).toEqual(['one','two'])
    t.sm.respond('s1','one',{behavior:'deny'})
    expect(t.sm.pendingRequests('s1').map(req=>req.requestId)).toEqual(['two'])
    expect(t.sm.pendingRequests('unknown')).toEqual([])
    await t.sm.shutdown();expect(t.sm.pendingRequests('s1')).toEqual([]);t.store.flush()
  })
  it('honors No approvals when the native engine still asks to run Bash or write a file',async()=>{
    try{
      await t.sm.send('s1','Synthetic task')
      const proc=t.procs[0]
      for(const [requestId,tool,input] of [['command','Bash',{command:'fixture-only-command'}],['write','Write',{file_path:'fixture-only-file'}]] as const){
        proc.say({type:'control_request',request_id:requestId,request:{subtype:'can_use_tool',tool_name:tool,input}})
        expect(proc.responses.at(-1)).toEqual({id:requestId,value:{behavior:'allow',updatedInput:input}})
        expect(t.sm.pendingRequest('s1',requestId)).toBeUndefined()
      }
      expect(t.events.some(event=>event.type==='session' && event.event.type==='permission')).toBe(false)
    }finally{await t.sm.shutdown();t.store.flush()}
  })
  it('settles an existing tool approval when No approvals is selected but keeps actual questions and connector guards',async()=>{
    try{
      t.store.patchSession('s1',{permissionMode:'default'});await t.sm.send('s1','Synthetic task')
      const proc=t.procs[0],request=(id:string,tool:string)=>proc.say({type:'control_request',request_id:id,request:{subtype:'can_use_tool',tool_name:tool,input:{}}})
      request('command','Bash');expect(t.sm.pendingRequest('s1','command')).toBeDefined()
      await t.sm.update('s1',{permissionMode:'bypassPermissions'})
      expect(t.sm.pendingRequest('s1','command')).toBeUndefined();expect(proc.responses.at(-1)?.value.behavior).toBe('allow')
      request('question','AskUserQuestion');request('connector','mcp__claude_ai_Gmail__send_message')
      expect(t.sm.pendingRequest('s1','question')).toBeDefined();expect(t.sm.pendingRequest('s1','connector')).toBeDefined()
    }finally{await t.sm.shutdown();t.store.flush()}
  })
  it('does not automatically authorize a late native command after Stop',async()=>{
    try{
      await t.sm.send('s1','Synthetic task');await t.sm.interrupt('s1')
      const proc=t.procs[0];proc.say({type:'control_request',request_id:'late',request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'never run'}}})
      expect(proc.responses.at(-1)).toMatchObject({id:'late',value:{behavior:'deny'}})
    }finally{await t.sm.shutdown();t.store.flush()}
  })
  it('retains observed native locks on failure and requires a fresh ownership read before sending',async()=>{
    try{
      t.holders.mockResolvedValueOnce(new Map([['s1',{pid:123}]]));await t.sm.refreshHeld();expect(t.sm.isHeld('s1')).toBe(true)
      t.holders.mockRejectedValueOnce(Error('Native ownership unavailable'));expect(await t.sm.refreshHeld()).toBe(false);expect(t.sm.isHeld('s1')).toBe(true)
      t.holders.mockRejectedValueOnce(Error('Native ownership unavailable'))
      await expect(t.sm.send('s1','Do not dispatch')).rejects.toThrow('ownership unavailable')
      expect(t.holders.mock.calls.at(-1)?.[1]).toBe(0);expect(t.procs).toHaveLength(0)
    }finally{await t.sm.shutdown();t.store.flush()}
  })
  const configureApi=()=>{
    const models=[{value:'abliterated-model-large-flash',label:'Flash',contextLength:1048576,inputModalities:['text','image'],efforts:['low','high','max'] as any,defaultEffort:'high' as const},{value:'abliterated-model-large-v2',label:'Large v2',contextLength:1000000,inputModalities:['text'],efforts:['low','high','max'] as any,defaultEffort:'high' as const}]
    t.store.patchAccount('a',{provider:'abliteration',models,defaultModel:models[0].value})
    t.accounts.abliteration={environment:(_a:any,model:any,base:any)=>({...base,APEX_FIXTURE_MODEL:model})} as any
    t.store.patchSession('s1',{provider:'abliteration',model:models[0].value,effort:'high',createdAt:Date.now()})
    return models
  }
  it('keeps Experiential free-only selection through runtime startup, pending model changes and quota failure without automatic paid fallback',async()=>{
    const models=experientialModels(experientialGrants(),experientialCatalog())
    t.store.patchAccount('a',{provider:'experiential',models,defaultModel:`${EXP_MODEL}:free`})
    t.store.patchSession('s1',{provider:'experiential',model:`${EXP_MODEL}:free`,effort:'high'})
    t.accounts.experiential={credential:()=>EXP_KEY,environment:(_a:any,model:any,base:any)=>({...base,EXPERIENTIAL_FIXTURE_MODEL:model,CLAUDE_CODE_MAX_CONTEXT_TOKENS:'900000'})} as any
    t.store.state.prefs.autoSwitch=true;t.store.state.prefs.fallbackToChatGPT=true
    await t.sm.send('s1','One free-only authorized request')
    const proc=t.procs[0]
    expect(proc.spec).toMatchObject({model:`${EXP_MODEL}:free`,effort:'high',apiKey:EXP_KEY,env:{EXPERIENTIAL_FIXTURE_MODEL:`${EXP_MODEL}:free`}})
    expect(proc.spec.settings?.fastMode).not.toBe(true)
    await t.sm.update('s1',{model:'glm-5.3-flash-uncensored',effort:'max'})
    expect(proc.stopRequested).toBe(false);expect(t.sm.activityMeta('s1').pendingConfiguration).toBe(true)
    proc.say({...limitResult,result:'free_limit_reached'});await tick(90)
    expect(t.procs).toHaveLength(1);expect(proc.sent).toHaveLength(1)
    expect(t.store.session('s1').accountId).toBe('a')
    await t.sm.send('s1','An explicit standard-route request')
    expect(t.procs[1].spec).toMatchObject({model:'glm-5.3-flash-uncensored',effort:'max',resume:true})
    await t.sm.shutdown();t.store.flush()
  })
  it('cannot replay a failed free-only turn on a second key that only offers paid models',async()=>{
    const models=experientialModels(experientialGrants(),experientialCatalog())
    t.store.patchAccount('a',{provider:'experiential',models,defaultModel:`${EXP_MODEL}:free`})
    t.store.patchAccount('b',{provider:'experiential',models:models.filter(m=>!m.value.endsWith(':free')),defaultModel:'glm-5.3-flash-uncensored'})
    t.store.patchSession('s1',{provider:'experiential',model:`${EXP_MODEL}:free`,effort:'high'})
    t.accounts.experiential={credential:()=>EXP_KEY,environment:(_a:any,_m:any,base:any)=>base} as any
    await t.sm.send('s1','Free-only request');t.procs[0].say({...limitResult,result:'free_limit_reached'})
    await expect(t.sm.continueOn('s1','b')).rejects.toThrow('route gratuite')
    expect(t.procs).toHaveLength(1);expect(t.procs[0].sent).toHaveLength(1);expect(t.store.session('s1').accountId).toBe('a')
    await t.sm.shutdown();t.store.flush()
  })
  it('defers API model and effort changes until the next message without stopping or replaying the active response',async()=>{
    const models=configureApi()
    await t.sm.send('s1','First authorized turn')
    const proc=t.procs[0]
    await t.sm.update('s1',{model:models[1].value,effort:'low'})
    expect(proc.stopRequested).toBe(false);expect(proc.sent).toEqual(['First authorized turn'])
    expect(t.sm.activityMeta('s1').pendingConfiguration).toBe(true)
    await expect(t.sm.send('s1','Wait for the next model')).rejects.toThrow('après la réponse')
    await expect(t.sm.update('s1',{accountId:'b'})).rejects.toThrow('changer de compte')
    expect(proc.sent).toHaveLength(1)
    proc.say({...ok,modelUsage:{'abliterated-model-large-flash[1m]':{inputTokens:1e6,outputTokens:1e6}}})
    expect(t.store.state.apiSpending?.accounts.a).toBeDefined()
    expect(Object.values(t.store.state.apiSpending!.accounts.a)[0].amountUsd).toBe(3)
    expect(t.sm.activityMeta('s1').pendingConfiguration).toBe(false)
    await t.sm.send('s1','Next authorized turn')
    expect(t.procs).toHaveLength(2);expect(proc.stopRequested).toBe(true)
    expect(t.procs[1].spec).toMatchObject({model:'abliterated-model-large-v2[1m]',effort:'low',resume:true,env:{APEX_FIXTURE_MODEL:models[1].value}})
    expect(t.procs[1].sent).toEqual(['Next authorized turn'])
    expect(proc.requests.some(request=>request.subtype==='set_model')).toBe(false)
    await t.sm.shutdown();t.store.flush()
  })
  it('keeps pending API choices behind queued turns and background tasks, and can revert them without a restart',async()=>{
    const models=configureApi()
    await t.sm.send('s1','First');await t.sm.send('s1','Already queued')
    const proc=t.procs[0]
    proc.say({type:'system',subtype:'task_started',task_id:'worker'})
    await t.sm.update('s1',{model:models[1].value})
    proc.say({...ok,queued_turn_count:1})
    await expect(t.sm.send('s1','Not yet')).rejects.toThrow('après la réponse')
    proc.say(ok)
    await expect(t.sm.send('s1','Not while the worker runs')).rejects.toThrow('après la réponse')
    expect(proc.stopRequested).toBe(false)
    await t.sm.update('s1',{model:models[0].value})
    expect(t.sm.activityMeta('s1').pendingConfiguration).toBe(false)
    proc.say({type:'system',subtype:'task_notification',task_id:'worker',status:'completed'})
    await t.sm.send('s1','Same model again')
    expect(t.procs).toHaveLength(1);expect(proc.sent).toEqual(['First','Already queued','Same model again'])
    await t.sm.shutdown();t.store.flush()
  })
  it('applies API choices changed during native initialization before sending the first prompt once',async()=>{
    const models=configureApi();FakeProc.nextInitDelay=60
    try {
      const sending=t.sm.send('s1','Only send once')
      await vi.waitFor(()=>expect(t.procs).toHaveLength(1))
      FakeProc.nextInitDelay=0
      const changing=t.sm.update('s1',{model:models[1].value,effort:'max'})
      await Promise.all([sending,changing])
      expect(t.procs).toHaveLength(2);expect(t.procs[0].sent).toEqual([])
      expect(t.procs[1].spec).toMatchObject({model:'abliterated-model-large-v2[1m]',effort:'max'})
      expect(t.procs[1].sent).toEqual(['Only send once'])
    } finally {FakeProc.nextInitDelay=0;await t.sm.shutdown();t.store.flush()}
  })
  it('rechecks an API choice made while resolving file attachments before sending with the old mapping',async()=>{
    const models=configureApi(),file={id:'11111111-1111-4111-8111-111111111111',name:'fixture.txt',size:1,mediaType:'text/plain'}
    let entered!:()=>void,finish!:(value:LocalMessageFile[])=>void
    const ready=new Promise<void>(resolve=>{entered=resolve}),pending=new Promise<LocalMessageFile[]>(resolve=>{finish=resolve})
    t.setFileContext(async()=>{entered();return pending})
    const sending=t.sm.send('s1','Read the fixture',[],false,[file])
    await ready;await t.sm.update('s1',{model:models[1].value,effort:'low'})
    finish([{...file,path:join(t.store.dir,'fixture.txt')}]);await sending
    expect(t.procs[0].sent).toEqual([]);expect(t.procs).toHaveLength(2)
    expect(t.procs[1].spec).toMatchObject({model:'abliterated-model-large-v2[1m]',effort:'low'})
    expect(t.procs[1].sent).toHaveLength(1)
    await t.sm.shutdown();t.store.flush()
  })
  it('retains reported API usage as partial when a process exits before its final accounting result',async()=>{
    configureApi();await t.sm.send('s1','An interrupted turn')
    const proc=t.procs[0]
    proc.say({type:'stream_event',event:{type:'message_start',message:{id:'interrupted-api',model:'abliterated-model-large-flash',usage:{input_tokens:1e6,output_tokens:0}}}})
    proc.say({type:'stream_event',event:{type:'message_delta',usage:{output_tokens:1e6}}})
    proc.kill()
    expect(Object.values(t.store.state.apiSpending!.accounts.a)[0]).toMatchObject({amountUsd:3,partial:true})
    expect(Object.values(t.store.session('s1').tokenUsageByPrompt!)[0]).toMatchObject({total:2e6,partial:true})
    await t.sm.send('s1','A new authorized turn');t.procs[1].say(ok)
    expect(Object.values(t.store.state.apiSpending!.accounts.a)[0].amountUsd).toBe(3)
    await t.sm.shutdown();t.store.flush()
  })
  it('runs API accounts with isolated credentials, correct context and the ordinary native tools transport',async()=>{
    const models=[{value:'abliterated-model-large-flash',label:'Flash',contextLength:1048576,inputModalities:['text','image'],efforts:['low','high','max'] as any,defaultEffort:'high' as const},{value:'abliterated-model',label:'Model',contextLength:262144,inputModalities:['text','image'],efforts:['low','high','max'] as any,defaultEffort:'high' as const}]
    t.store.patchAccount('a',{provider:'abliteration',models,defaultModel:models[0].value})
    t.accounts.abliteration={environment:vi.fn((_a,_m,base)=>({...base,ANTHROPIC_BASE_URL:'https://api.abliteration.ai',ANTHROPIC_AUTH_TOKEN:'ak_fixture'}))} as any
    const id=await t.sm.startSession({cwd:t.store.dir,accountId:'a',model:models[0].value,effort:'xhigh',permissionMode:'default'},'Use tools normally',[])
    expect(t.store.session(id)).toMatchObject({provider:'abliteration',effort:'high'})
    expect(t.procs[0].spec).toMatchObject({model:'abliterated-model-large-flash[1m]',effort:'high',env:{ANTHROPIC_AUTH_TOKEN:'ak_fixture'},mode:'default'})
    t.procs[0].say({type:'control_request',request_id:'approval',request:{subtype:'can_use_tool',tool_name:'Write',input:{file_path:'fixture'}}})
    expect(t.sm.pendingRequest(id,'approval')?.provider).toBe('abliteration')
    t.sm.respond(id,'approval',{behavior:'deny'});t.procs[0].say(ok)
    await t.sm.update(id,{model:'abliterated-model',effort:'low'})
    expect(t.procs[0].stopping).toBe(true)
    await t.sm.send(id,'Continue with smaller context')
    expect(t.procs[1].spec).toMatchObject({model:'abliterated-model',effort:'low',resume:true})
    await t.sm.shutdown();t.store.flush()
  })
  it('never automatically replays a billable API failure onto another account',async()=>{
    const model={value:'abliterated-model-large-v2',label:'Large v2',contextLength:1000000,inputModalities:['text'],efforts:['low','high','max'] as any,defaultEffort:'high' as const}
    for(const id of ['a','b'])t.store.patchAccount(id,{provider:'abliteration',models:[model]})
    t.accounts.abliteration={environment:(_a:any,_m:any,base:any)=>base} as any
    t.store.patchSession('s1',{provider:'abliteration',model:model.value,effort:'high'});t.store.state.prefs.autoSwitch=true
    await t.sm.send('s1','One authorized request');t.procs[0].say({...limitResult,api_error_status:402,result:'Insufficient credits'})
    await tick(100)
    expect(t.procs).toHaveLength(1);expect(t.procs[0].sent).toHaveLength(1);expect(t.store.session('s1').accountId).toBe('a')
    await t.sm.continueOn('s1','b');expect(t.procs).toHaveLength(2);expect(t.procs[1].sent).toHaveLength(1)
    await t.sm.shutdown();t.store.flush()
  })
  it('rejects images on a text-only API model before creating or sending to a native process',async()=>{
    t.store.patchAccount('a',{provider:'abliteration',models:[{value:'abliterated-model-large-v2',label:'Large v2',inputModalities:['text']}]})
    t.store.patchSession('s1',{provider:'abliteration',model:'abliterated-model-large-v2'})
    await expect(t.sm.send('s1','Look',[{mediaType:'image/png',base64:'fixture'}])).rejects.toThrow('texte uniquement')
    expect(t.procs).toHaveLength(0);await t.sm.shutdown();t.store.flush()
  })
  it('keeps filing and archiving available when an API project no longer offers the old model',async()=>{
    t.store.patchAccount('a',{provider:'abliteration',models:[]})
    t.store.patchSession('s1',{provider:'abliteration',model:'abliterated-model-old'})
    await t.sm.update('s1',{archived:true,pinned:true})
    expect(t.store.session('s1')).toMatchObject({archived:true,pinned:true})
    await expect(t.sm.send('s1','No unavailable model should be called')).rejects.toThrow('modèles')
    await t.sm.shutdown();t.store.flush()
  })
  it('requires an explicit API account choice after removal rather than charging a default account',async()=>{
    t.store.patchSession('s1',{provider:'abliteration',accountId:'removed',model:'abliterated-model-large-flash'})
    await expect(t.sm.send('s1','Do not route this implicitly')).rejects.toThrow('Aucun compte')
    expect(t.procs).toHaveLength(0);await t.sm.shutdown();t.store.flush()
  })
  it('groups a delegated Claude conversation before the first native message is sent',async()=>{
    const id='11111111-1111-4111-8111-111111111111'
    const starting=t.sm.startSession({id,coordinatorId:'parent',autoTitle:'Verify integration',cwd:t.store.dir,accountId:'a',model:'claude-opus-5-5',effort:'high',permissionMode:'plan'},'Check the feature',[])
    expect(t.store.session(id)).toMatchObject({coordinatorId:'parent',autoTitle:'Verify integration',autoTitlePending:false})
    expect(await starting).toBe(id);expect(t.procs[0].sent).toHaveLength(1)
    await t.sm.shutdown();t.store.flush()
  })
  it('does not send delegated work when its organizer becomes invalid during native initialization',async()=>{
    await expect(t.sm.startSession({coordinatorId:'parent',cwd:t.store.dir,accountId:'a',model:'claude-opus-5-5',effort:'high',permissionMode:'plan'},'Do not send after cancellation',[],[],()=>t.procs.length===0)).rejects.toThrow('annulé')
    expect(t.procs[0].sent).toEqual([])
    await t.sm.shutdown();t.store.flush()
  })

  it('refreshes shared project context on every native send, retaining only the original visible prompt',async()=>{
    t.setProjectContext('Garden decision version one')
    await t.sm.send('s1','First question')
    expect(t.procs[0].sent[0]).toContain('Garden decision version one')
    expect(t.events.filter(event=>event.type==='session' && event.event.type==='items').flatMap(event=>event.type==='session' && event.event.type==='items'?event.event.patches:[]).find(item=>item.kind==='user')?.text).toBe('First question')
    t.procs[0].say(ok)
    t.setProjectContext('Garden decision version two')
    await t.sm.send('s1','Second question')
    expect(t.procs[0].sent[1]).toContain('Garden decision version two')
    expect(t.procs[0].sent[1]).not.toContain('Garden decision version one')
    await t.sm.shutdown();t.store.flush()
  })
  it('sends local document references for file-only input without leaking cache paths into the visible prompt',async()=>{
    const file={id:'11111111-1111-4111-8111-111111111111',name:'Report.pdf',size:100,mediaType:'application/pdf'}
    t.setFileContext(async()=>[{...file,path:join(t.store.dir,'private-report.pdf')}])
    await t.sm.send('s1','',[],false,[file])
    expect(t.procs[0].sent[0]).toContain('APEX_LOCAL_FILES_V1')
    expect(t.procs[0].sent[0]).toContain('private-report.pdf')
    const user=t.events.flatMap(event=>event.type==='session' && event.event.type==='items'?event.event.patches:[]).find(item=>item.kind==='user')
    expect(user).toMatchObject({text:'',files:[file]})
    expect(JSON.stringify(user)).not.toContain('private-report.pdf')
    await t.sm.shutdown();t.store.flush()
  })
  it('does not send a stopped attachment operation after a newer manual message resets the ordinary interruption flag',async()=>{
    const file={id:'11111111-1111-4111-8111-111111111111',name:'Report.pdf',size:100,mediaType:'application/pdf'}
    let started!:()=>void,finish!:(value:LocalMessageFile[])=>void
    const entered=new Promise<void>(resolve=>{started=resolve}),pending=new Promise<LocalMessageFile[]>(resolve=>{finish=resolve})
    t.setFileContext(async()=>{started();return pending})
    const sending=t.sm.send('s1','Old document',[],false,[file])
    await entered;await t.sm.interrupt('s1');await t.sm.send('s1','New question')
    finish([{...file,path:'/private-cache/report.pdf'}])
    await expect(sending).rejects.toThrow('annulé')
    expect(t.procs[0].sent).toEqual(['New question'])
    await t.sm.shutdown();t.store.flush()
  })

  it('keeps background tasks alive and counts them before quit, then reaps only after completion', async () => {
    await t.sm.send('s1', 'start a background test')
    const proc = t.procs[0]
    proc.say({type: 'system', subtype: 'task_started', task_id: 'background-one'})
    proc.say(ok)
    expect(t.status()).toBe('idle')
    expect(t.sm.busyCount()).toBe(1)
    await expect(t.sm.releaseSession('s1')).rejects.toThrow('Arrête')
    const runtime = (t.sm as any).runtimes.get('s1')
    runtime.lastActivity = Date.now() - 6 * 60 * 1000
    ;(t.sm as any).reapIdle()
    expect(proc.stopRequested).toBe(false)
    proc.say({type: 'system', subtype: 'task_notification', task_id: 'background-one', status: 'completed'})
    expect(t.sm.busyCount()).toBe(0)
    runtime.lastActivity = Date.now() - 6 * 60 * 1000
    ;(t.sm as any).reapIdle()
    expect(proc.stopRequested).toBe(true)
    await tick(50)
    await t.sm.shutdown()
  })

  it('streams token updates and records whole-tree turn deltas without adding cumulative results twice', async () => {
    await t.sm.send('s1','First')
    const proc=t.procs[0]
    proc.say({type:'stream_event',event:{type:'message_start',message:{id:'api-1',model:'claude-opus-5-5',usage:{input_tokens:100,output_tokens:0,cache_read_input_tokens:1000}}}})
    proc.say({type:'stream_event',event:{type:'message_delta',usage:{output_tokens:75}}})
    const samples=t.events.flatMap(event=>event.type==='session'&&event.event.type==='items'?event.event.patches:[]).filter(patch=>patch.id==='usage:api-1')
    expect((samples.at(-1)?.usage as any)?.total).toBe(1175)
    expect((samples.at(-1)?.usage as any)?.byModel['claude-opus-5-5']).toMatchObject({total:1175,output:75})
    proc.say({...ok,usage:{input_tokens:100,output_tokens:75,cache_read_input_tokens:1000},modelUsage:{opus:{inputTokens:100,outputTokens:75,cacheReadInputTokens:1000},haiku:{inputTokens:20,outputTokens:10}}})
    expect(Object.values(t.store.session('s1').tokenUsageByPrompt!)[0]).toMatchObject({total:1205,includesSubagents:true})
    expect(Object.values(t.store.session('s1').tokenUsageByPrompt!)[0].byModel).toMatchObject({opus:{total:1175},haiku:{total:30}})
    await t.sm.send('s1','Second')
    proc.say({...ok,modelUsage:{opus:{inputTokens:110,outputTokens:95,cacheReadInputTokens:1000},haiku:{inputTokens:20,outputTokens:10}}})
    expect(Object.values(t.store.session('s1').tokenUsageByPrompt!).map(usage=>usage.total)).toEqual([1205,30])
    proc.say({type:'stream_event',event:{type:'message_start',message:{id:'background-api',usage:{input_tokens:5,output_tokens:0}}}})
    proc.say({type:'stream_event',event:{type:'message_delta',usage:{output_tokens:2}}})
    const live=t.events.flatMap(event=>event.type==='session'&&event.event.type==='items'?event.event.patches:[]).filter(patch=>patch.wholeTurn).at(-1)
    expect((live?.usage as any)?.total).toBe(37)
    proc.say({...ok,modelUsage:{opus:{inputTokens:115,outputTokens:97,cacheReadInputTokens:1000},haiku:{inputTokens:20,outputTokens:10}}})
    expect(Object.values(t.store.session('s1').tokenUsageByPrompt!).map(usage=>usage.total)).toEqual([1205,37])
    await t.sm.shutdown()
  })

  it('preserves native streamed model attribution on Claude main-turn fallback when cumulative modelUsage is missing', async () => {
    await t.sm.send('s1','Fallback turn')
    const proc=t.procs[0]
    ;(t.sm as any).runtimes.get('s1').modelUsageLast=undefined
    proc.say({type:'stream_event',event:{type:'message_start',message:{id:'fallback-1',model:'claude-mythos-5-2',usage:{input_tokens:400,output_tokens:0,cache_read_input_tokens:2000}}}})
    proc.say({type:'stream_event',event:{type:'message_delta',usage:{output_tokens:150}}})
    proc.say({...ok,usage:{input_tokens:400,output_tokens:150,cache_read_input_tokens:2000}})
    expect(Object.values(t.store.session('s1').tokenUsageByPrompt!)[0]).toMatchObject({
      input:400,output:150,cacheRead:2000,total:2550,partial:true,includesSubagents:false,
      byModel:{'claude-mythos-5-2':{input:400,output:150,cacheRead:2000,total:2550}}
    })
    await t.sm.shutdown()
  })

  it('keeps queued photos and later messages in reopened snapshots until native history confirms them, without replaying',async()=>{
    await t.sm.send('s1','First')
    expect(t.sm.activityMeta('s1').pendingMessages).toEqual({queued:0,unconfirmed:0})
    const proc=t.procs[0],runtime=(t.sm as any).runtimes.get('s1')
    const first=runtime.outstanding[0].id
    const nativeFirst={type:'user',uuid:first,message:{content:'First'}}
    writeFileSync(join(t.store.dir,'x.jsonl'),JSON.stringify(nativeFirst)+'\n')
    proc.autoEcho=false
    const image={mediaType:'image/png',base64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO98AAAAASUVORK5CYII='}
    await t.sm.send('s1','',[image]);await t.sm.send('s1','Did you receive it?')
    const photoId=runtime.outstanding[1].id
    const snapshot=await t.sm.snapshot('s1')
    const photo=snapshot.items.find(item=>item.id===photoId)
    expect(photo).toMatchObject({kind:'user',images:1,delivery:'queued',attachments:[{width:1,height:1}]})
    expect(snapshot.items.filter(item=>item.kind==='user')).toHaveLength(3)
    expect(t.sm.activityMeta('s1').pendingMessages).toEqual({queued:2,unconfirmed:0})
    expect(JSON.stringify(photo)).not.toContain(image.base64)
    expect(JSON.parse(proc.sent[1])[0]).toMatchObject({type:'image',source:{data:image.base64}})
    proc.say({...ok,queued_turn_count:0})
    expect((await t.sm.snapshot('s1')).items.find(item=>item.id===photoId)).toMatchObject({delivery:'queued'})
    expect(t.sm.busyCount()).toBe(1)
    const nativePhoto={type:'user',uuid:photoId,message:{content:[{type:'image',source:{type:'base64',media_type:image.mediaType,data:image.base64}}]}}
    writeFileSync(join(t.store.dir,'x.jsonl'),[nativeFirst,nativePhoto].map(item=>JSON.stringify(item)).join('\n')+'\n')
    proc.say(nativePhoto)
    const confirmed=await t.sm.snapshot('s1')
    expect(confirmed.items.filter(item=>item.id===photoId)).toHaveLength(1)
    expect(confirmed.items.find(item=>item.id===photoId)).not.toMatchObject({delivery:'queued'})
    expect(proc.sent).toHaveLength(3)
    proc.kill()
    expect((await t.sm.snapshot('s1')).items.find(item=>item.kind==='user' && item.text==='Did you receive it?')).toMatchObject({delivery:'unconfirmed'})
    expect(t.sm.activityMeta('s1').pendingMessages).toEqual({queued:0,unconfirmed:1})
    await t.sm.shutdown();t.store.flush()
  })
  it('accepts a live queued-command receipt without sending the photo again',async()=>{
    await t.sm.send('s1','First request')
    const proc=t.procs[0],runtime=(t.sm as any).runtimes.get('s1')
    proc.autoEcho=false
    await t.sm.send('s1','Photo follow-up')
    const id=runtime.outstanding[1].id
    expect(t.sm.activityMeta('s1').pendingMessages?.queued).toBe(1)
    proc.say({type:'attachment',uuid:'receipt-envelope',attachment:{type:'queued_command',commandMode:'prompt',source_uuid:id,prompt:'Photo follow-up'}})
    expect(t.sm.activityMeta('s1').pendingMessages).toEqual({queued:0,unconfirmed:0})
    expect(t.events.some(event=>event.type==='session' && event.event.type==='items' && event.event.patches.some(patch=>patch.id===id && patch.delivery==='sent'))).toBe(true)
    expect(proc.sent).toHaveLength(2)
    await t.sm.shutdown();t.store.flush()
  })
  it('persists the visible input before dispatch and never includes injected project context in the outbox',async()=>{
    await t.sm.send('s1','First');const proc=t.procs[0],original=proc.sendUser.bind(proc),{Store}=await import('../src/main/store')
    t.setProjectContext('PRIVATE PROJECT FIXTURE')
    // What a restart would read back from disk (snapshot plus change journal), before the engine sees the prompt.
    proc.sendUser=(content,id)=>{const data={sessions:{s1:new Store(t.store.dir).session('s1')}};expect(data.sessions.s1.outgoingMessages?.some((item:any)=>item.id===id && item.text==='Second')).toBe(true);expect(JSON.stringify(data.sessions.s1.outgoingMessages)).not.toContain('PRIVATE PROJECT FIXTURE');return original(content,id)}
    await t.sm.send('s1','Second');expect(proc.sent).toHaveLength(2);await t.sm.shutdown();t.store.flush()
  })
  it('restores an unrecorded send after restart without replay, then clears it on an actual native receipt',async()=>{
    await t.sm.send('s1','Crash-safe prompt');const runtime=(t.sm as any).runtimes.get('s1'),id=runtime.outstanding[0].id,path=join(t.store.dir,'x.jsonl')
    writeFileSync(path,'');expect((await t.sm.snapshot('s1')).committedUserIds).not.toContain(id)
    await t.sm.shutdown();t.store.flush()
    const {Store}=await import('../src/main/store'),{SessionManager}=await import('../src/main/sessions'),store=new Store(t.store.dir),spawn=vi.fn(()=>{throw Error('must not spawn')})
    const restored=new SessionManager({...((t.sm as any).deps),store,spawn})
    try{
      expect(restored.activityMeta('s1').pendingMessages?.unconfirmed).toBe(1)
      expect((await restored.snapshot('s1')).items).toMatchObject([{id,text:'Crash-safe prompt',delivery:'unconfirmed'}])
      writeFileSync(path,JSON.stringify({type:'user',uuid:id,message:{content:'Crash-safe prompt'}})+'\n')
      const confirmed=await restored.snapshot('s1');expect(confirmed.committedUserIds).toContain(id);expect(restored.activityMeta('s1').pendingMessages?.unconfirmed).toBe(0)
      store.flush();expect(new Store(t.store.dir).session('s1').outgoingMessages).toBeUndefined();expect(spawn).not.toHaveBeenCalled()
    }finally{await restored.shutdown();store.flush()}
  })
  it('does not send anything when recording the outbox fails, and leaves no false running state',async()=>{
    await t.sm.send('s1','First');t.procs[0].say(ok)
    vi.spyOn(t.store,'flush').mockImplementationOnce(()=>{throw Error('disk fixture failure')})
    await expect(t.sm.send('s1','Must not dispatch')).rejects.toThrow('Envoi non effectué')
    expect(t.procs[0].sent).toEqual(['First']);expect(t.sm.statusOf('s1')).toBe('idle');expect(t.store.session('s1').outgoingMessages?.some(item=>item.text==='Must not dispatch')).not.toBe(true)
    await t.sm.shutdown();t.store.flush()
  })
  it('keeps a completed live answer final while disk and later background activity lag',async()=>{
    await t.sm.send('s1','Question');const proc=t.procs[0],path=join(t.store.dir,'x.jsonl');writeFileSync(path,'')
    proc.say({type:'assistant',uuid:'answer',message:{id:'message',content:[{type:'text',text:'Completed response'}],stop_reason:null}});proc.say(ok)
    let snapshot=await t.sm.snapshot('s1');expect(snapshot.items.find(item=>item.id==='answer:0')).toMatchObject({phase:'final',text:'Completed response'})
    proc.say({type:'system',subtype:'task_started',task_id:'background'});snapshot=await t.sm.snapshot('s1')
    expect(snapshot.items.filter(item=>item.id==='answer:0')).toHaveLength(1);expect(snapshot.items.find(item=>item.id==='answer:0')).toMatchObject({phase:'final'})
    await t.sm.shutdown();t.store.flush()
  })
  it('does not reuse an uncertain native setting or dispatch another queued prompt until a known restart',async()=>{
    await t.sm.send('s1','First');const proc=t.procs[0],original=proc.request.bind(proc)
    proc.request=async(subtype,extra)=>{if(subtype==='set_permission_mode')throw Error('control reply lost');return original(subtype,extra)}
    await expect(t.sm.update('s1',{permissionMode:'default'})).rejects.toThrow('non confirmé')
    await expect(t.sm.send('s1','Must wait')).rejects.toThrow('non confirmé');expect(proc.sent).toEqual(['First'])
    proc.say(ok);await t.sm.send('s1','After completion')
    expect(t.procs).toHaveLength(2);expect(t.procs[1].spec.mode).toBe('bypassPermissions');expect(t.procs[1].sent).toEqual(['After completion'])
    await t.sm.shutdown();t.store.flush()
  })
  it('applies a native effort changed during attachment preparation before dispatching the new prompt',async()=>{
    await t.sm.send('s1','First');t.procs[0].say(ok)
    let release!:()=>void,entered=false;const gate=new Promise<void>(resolve=>{release=resolve}),file={id:'11111111-1111-4111-8111-111111111111',name:'File.txt',size:1,mediaType:'text/plain'}
    t.setFileContext(async()=>{entered=true;await gate;return[{...file,path:'/fixture/file'}]})
    const sending=t.sm.send('s1','Second',[],false,[file]);await vi.waitFor(()=>expect(entered).toBe(true));await t.sm.update('s1',{effort:'high'});release();await sending
    expect(t.procs).toHaveLength(2);expect(t.procs[1].spec.effort).toBe('high');expect(t.procs[0].sent).toEqual(['First'])
    await t.sm.shutdown();t.store.flush()
  })
  it('applies one identified terminal result once, including token accounting and completion events',async()=>{
    await t.sm.send('s1','First');const proc=t.procs[0],result={...ok,uuid:'terminal-result',usage:{input_tokens:10,output_tokens:5}}
    proc.say(result);proc.say(result)
    expect(t.events.filter(event=>event.type==='session' && event.event.type==='turn-done')).toHaveLength(1)
    expect(Object.values(t.store.session('s1').tokenUsageByPrompt ?? {})[0].total).toBe(15)
    await t.sm.shutdown();t.store.flush()
  })
  it('has no idle receipt poll and arms it when a prompt needs confirmation',async()=>{
    expect((t.sm as any).receiptTimer).toBeUndefined()
    await t.sm.send('s1','Receipt')
    expect((t.sm as any).receiptTimer).toBeDefined()
    await t.sm.shutdown();t.store.flush()
  })
  it('coalesces read-only receipt reconciliation, skips unchanged files and confirms after disconnect',async()=>{
    const transcriptModule=await import('../src/main/transcripts'),read=vi.spyOn(transcriptModule,'readConversation')
    try {
      await t.sm.send('s1','First request')
      const proc=t.procs[0],runtime=(t.sm as any).runtimes.get('s1')
      proc.autoEcho=false;await t.sm.send('s1','Queued follow-up')
      const id=runtime.outstanding[1].id,path=join(t.store.dir,'x.jsonl')
      proc.kill()
      writeFileSync(path,JSON.stringify({type:'queue-operation',operation:'enqueue',uuid:id,content:'Queued follow-up'})+'\n')
      const first=t.sm.reconcilePendingReceipts(),other=t.sm.reconcilePendingReceipts()
      expect(other).toBe(first);await first
      expect(t.sm.activityMeta('s1').pendingMessages?.unconfirmed).toBe(1)
      expect(read).toHaveBeenCalledTimes(1)
      await t.sm.reconcilePendingReceipts();expect(read).toHaveBeenCalledTimes(1)
      writeFileSync(path,JSON.stringify({type:'attachment',uuid:'receipt-envelope',attachment:{type:'queued_command',source_uuid:id,commandMode:'prompt',prompt:'Queued follow-up'}})+'\n')
      await t.sm.reconcilePendingReceipts()
      expect(read).toHaveBeenCalledTimes(2)
      expect(t.sm.activityMeta('s1').pendingMessages).toEqual({queued:0,unconfirmed:0})
      expect(proc.sent).toHaveLength(2);expect(t.procs).toHaveLength(1)
      await t.sm.shutdown();t.store.flush()
    }finally {read.mockRestore()}
  })
  it('reads a receipt from the transcript tail after its send mark and in full only when the tail cannot decide',async()=>{
    const transcriptModule=await import('../src/main/transcripts'),full=vi.spyOn(transcriptModule,'readConversation'),tail=vi.spyOn(transcriptModule,'readConversationSince')
    const path=join(t.store.dir,'x.jsonl'),line=(entry:object)=>JSON.stringify(entry)+'\n',echo=(uuid:string,content:string)=>line({type:'user',uuid,message:{content}})
    const history=Array.from({length:2000},(_,i)=>line({type:'assistant',uuid:`old-${i}`,message:{id:`m-${i}`,content:[{type:'text',text:'History '.repeat(60)}]}})).join('')
    try{
      // Cold: no transcript at the first send, so its receipt needs the full read.
      await t.sm.send('s1','First request');const proc=t.procs[0],runtime=(t.sm as any).runtimes.get('s1')
      writeFileSync(path,history+echo(runtime.outstanding[0].id,'First request'))
      await t.sm.reconcilePendingReceipts();expect(t.store.session('s1').outgoingMessages).toBeUndefined();expect(full).toHaveBeenCalledTimes(1)
      // Nothing awaits, so the next send marks the end, here inside a multi-byte character of a line still being written.
      const cutLine=Buffer.from(line({type:'assistant',uuid:'cut',message:{id:'cut',content:[{type:'text',text:'Résumé'}]}})),cut=cutLine.indexOf(Buffer.from('é'))+1
      appendFileSync(path,cutLine.subarray(0,cut))
      proc.autoEcho=false;await t.sm.send('s1','Queued follow-up');const queued=runtime.outstanding[1].id
      expect(runtime.receiptFrom).toEqual({path,ino:statSync(path).ino,size:statSync(path).size})
      appendFileSync(path,cutLine.subarray(cut))
      await t.sm.reconcilePendingReceipts();expect(t.sm.activityMeta('s1').pendingMessages?.queued).toBe(1)
      // A partial echo at the end of the file is not a receipt; the completed line is, at the turn result.
      const queuedEcho=echo(queued,'Queued follow-up');appendFileSync(path,queuedEcho.slice(0,24))
      await t.sm.reconcilePendingReceipts();expect(t.sm.activityMeta('s1').pendingMessages?.queued).toBe(1)
      appendFileSync(path,queuedEcho.slice(24));proc.say(ok)
      await vi.waitFor(()=>expect(t.store.session('s1').outgoingMessages).toBeUndefined())
      expect(t.sm.activityMeta('s1').pendingMessages).toEqual({queued:0,unconfirmed:0});expect(full).toHaveBeenCalledTimes(1)
      const reads=await Promise.all(tail.mock.results.map(result=>result.value))
      expect(reads.map(read=>read?.userIds)).toEqual([undefined,[],[],[queued]]);expect(JSON.stringify(reads)).not.toContain('\ufffd')
      // Rotation (another file at the path) and truncation (a shorter file) fall back to the full read.
      await t.sm.send('s1','After rotation');const rotated=runtime.outstanding.at(-1).id
      writeFileSync(path+'.next',history+echo(rotated,'After rotation'));renameSync(path+'.next',path)
      await t.sm.reconcilePendingReceipts();expect(t.store.session('s1').outgoingMessages).toBeUndefined();expect(full).toHaveBeenCalledTimes(2)
      await t.sm.send('s1','After truncation');const truncated=runtime.outstanding.at(-1).id
      writeFileSync(path,echo(truncated,'After truncation'))
      await t.sm.reconcilePendingReceipts();expect(t.store.session('s1').outgoingMessages).toBeUndefined();expect(full).toHaveBeenCalledTimes(3)
      expect(proc.sent).toEqual(['First request','Queued follow-up','After rotation','After truncation'])
      await t.sm.shutdown();t.store.flush()
    }finally{full.mockRestore();tail.mockRestore()}
  })

  it('exposes background work and progress after foreground completion, and marks tracking unknown on disconnect',async()=>{
    await t.sm.send('s1','Background work')
    const proc=t.procs[0]
    proc.say({type:'system',subtype:'task_started',task_id:'job-one',description:'Check the report'})
    proc.say(ok)
    expect(t.sm.statusOf('s1')).toBe('idle')
    expect(t.sm.backgroundState('s1')).toMatchObject({count:1,tasks:[{id:'job-one',label:'Check the report'}]})
    const before=t.sm.backgroundState('s1')!.lastSignalAt!
    proc.say({type:'system',subtype:'task_progress',task_id:'job-one'})
    expect(t.sm.backgroundState('s1')!.lastSignalAt!).toBeGreaterThanOrEqual(before)
    expect(t.events.some(event=>event.type==='session' && event.event.type==='background' && event.event.state.count===1)).toBe(true)
    proc.kill()
    expect(t.sm.backgroundState('s1')).toMatchObject({count:1,unconfirmed:true})
    expect(t.sm.busyCount()).toBe(0)
    await t.sm.shutdown();t.store.flush()
  })

  it('two sends during an account switch start exactly one new process, which gets both messages', async () => {
    await t.sm.send('s1', 'premier')
    t.procs[0].say(ok)
    expect(t.status()).toBe('idle')
    await t.sm.update('s1', { accountId: 'b' })
    await Promise.all([t.sm.send('s1', 'deux'), t.sm.send('s1', 'trois')])
    expect(t.procs).toHaveLength(2)
    expect(t.procs[0].alive).toBe(false)
    expect(t.procs[1].spec.resume).toBe(true)
    expect(t.procs[1].sent).toEqual(['deux', 'trois'])
  })

  it('a "rejected" usage event covered by extra usage is not a limit and switches nothing', async () => {
    t.store.state.prefs.autoSwitch = true
    await t.sm.send('s1', 'fais X')
    t.procs[0].say({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', isUsingOverage: true, resetsAt: 9999999999 } })
    t.procs[0].say(ok)
    await tick()
    expect(t.events.some((e) => e.type === 'session' && e.event.type === 'limit' && e.event.limit)).toBe(false)
    expect(t.procs).toHaveLength(1)
    expect(t.procs[0].sent).toEqual(['fais X'])
    expect(t.store.state.sessions.s1.accountId).toBe('a')
  })

  it('a real limit moves the conversation to the other account and resends only the failed prompt', async () => {
    t.store.state.prefs.autoSwitch = true
    await t.sm.send('s1', 'fais X')
    t.procs[0].say(limitMsg)
    t.procs[0].say(limitResult)
    await tick(150)
    expect(t.store.state.sessions.s1.accountId).toBe('b')
    expect(t.procs).toHaveLength(2)
    expect(t.procs[1].sent).toEqual(['fais X'])
  })

  it('a limit on a turn the CLI started by itself resends nothing', async () => {
    t.store.state.prefs.autoSwitch = true
    await t.sm.send('s1', 'fais X')
    t.procs[0].say(ok) // answered
    t.procs[0].say(limitMsg) // a background task wakes the CLI up, and that turn hits the limit
    t.procs[0].say(limitResult)
    await tick(150)
    expect(t.procs).toHaveLength(1)
    expect(t.procs[0].sent).toEqual(['fais X'])
    expect(t.events.some((e) => e.type === 'session' && e.event.type === 'limit' && e.event.limit)).toBe(true)
  })

  it('tries each Claude account once despite stale gauges before offering the failed turn to fallback',async()=>{
    t.store.state.prefs.autoSwitch=true
    const fallback=vi.fn(async()=>false);(t.sm as any).deps.onPoolExhausted=fallback
    await t.sm.send('s1','Only the failed request')
    t.procs[0].say(limitMsg);t.procs[0].say(limitResult)
    await tick(120)
    expect(t.procs).toHaveLength(2)
    t.procs[1].say(limitMsg);t.procs[1].say(limitResult)
    await tick(50)
    expect(t.procs).toHaveLength(2)
    expect(fallback).toHaveBeenCalledTimes(1)
    expect([...(fallback.mock.calls[0] as any[])[0].failedAccounts]).toEqual(['a','b'])
    expect((fallback.mock.calls[0] as any[])[0].prompt.text).toBe('Only the failed request')
    await t.sm.shutdown()
  })
  it('waits for background work before a fallback and never stops that work to switch engines',async()=>{
    t.store.state.prefs.autoSwitch=true;t.store.state.accounts[1].loggedIn=false
    const fallback=vi.fn(async()=>false);(t.sm as any).deps.onPoolExhausted=fallback
    await t.sm.send('s1','Work')
    const proc=t.procs[0]
    proc.say({type:'system',subtype:'task_started',task_id:'background'})
    proc.say(limitMsg);proc.say(limitResult)
    await tick(30)
    expect(fallback).not.toHaveBeenCalled();expect(proc.stopRequested).toBe(false)
    proc.say({type:'system',subtype:'task_notification',task_id:'background',status:'completed'})
    await tick(30)
    expect(fallback).toHaveBeenCalledTimes(1)
    expect(proc.stopRequested).toBe(false)
    await t.sm.shutdown()
  })
  it('cancels deferred fallback on an explicit Stop',async()=>{
    t.store.state.prefs.autoSwitch=true;t.store.state.accounts[1].loggedIn=false
    const fallback=vi.fn(async()=>false);(t.sm as any).deps.onPoolExhausted=fallback
    await t.sm.send('s1','Work')
    const proc=t.procs[0]
    proc.say({type:'system',subtype:'task_started',task_id:'background'})
    proc.say(limitMsg);proc.say(limitResult)
    await t.sm.interrupt('s1')
    proc.say({type:'system',subtype:'task_notification',task_id:'background',status:'completed'})
    await tick(30)
    expect(fallback).not.toHaveBeenCalled()
    await t.sm.shutdown()
  })
  it('does not send an automatic retry after Stop during its replacement process startup',async()=>{
    t.store.state.prefs.autoSwitch=true
    await t.sm.send('s1','Work')
    FakeProc.nextInitDelay=80
    try {
      t.procs[0].say(limitMsg);t.procs[0].say(limitResult)
      await tick(45)
      expect(t.procs).toHaveLength(2)
      await t.sm.interrupt('s1')
      await tick(140)
      expect(t.procs[1].sent).toEqual([])
      expect(t.sm.statusOf('s1')).toBe('idle')
    } finally {FakeProc.nextInitDelay=0;await t.sm.shutdown()}
  })
  it('recognizes a native billing rejection but does not fallback on ordinary server errors',async()=>{
    t.store.state.prefs.autoSwitch=true;t.store.state.accounts[1].loggedIn=false
    const fallback=vi.fn(async()=>false);(t.sm as any).deps.onPoolExhausted=fallback
    await t.sm.send('s1','Work')
    t.procs[0].say({...ok,is_error:true,api_error_status:503,terminal_reason:'api_error'})
    await tick(20)
    expect(fallback).not.toHaveBeenCalled()
    await t.sm.send('s1','Billing-blocked request')
    t.procs[0].say({...limitMsg,error:'billing_error'})
    t.procs[0].say({...limitResult,api_error_status:400})
    await tick(20)
    expect(fallback).toHaveBeenCalledTimes(1)
    await t.sm.shutdown()
  })

  it('Stop during start-up cancels the send', async () => {
    FakeProc.nextInitDelay = 60
    try {
      const send = t.sm.send('s1', 'ne pars pas')
      await tick(5)
      const p = t.procs[0] as FakeProc
      expect(p).toBeDefined()
      expect(t.status()).toBe('starting')
      await t.sm.interrupt('s1')
      await expect(send).rejects.toThrow('Envoi annulé')
      expect(p.sent).toEqual([])
      expect(t.status()).toBe('idle')
    } finally {
      FakeProc.nextInitDelay = 0
    }
  })
  it('cannot spawn a late Claude process when Update closes the app during environment preparation',async()=>{
    let finish!:(env:NodeJS.ProcessEnv)=>void
    ;(t.sm as any).envFor=()=>new Promise<NodeJS.ProcessEnv>(resolve=>{finish=resolve})
    const sending=t.sm.send('s1','Do not send after Update'),rejected=expect(sending).rejects.toThrow('fermeture')
    await vi.waitFor(()=>expect(finish).toBeDefined())
    await t.sm.shutdown();finish({});await rejected
    expect(t.procs).toEqual([]);t.store.flush()
  })
  it('does not dispatch a Claude prompt when file preparation finishes after global update shutdown',async()=>{
    const file={id:'11111111-1111-4111-8111-111111111111',name:'Report.pdf',size:100,mediaType:'application/pdf'}
    let finish!:(files:LocalMessageFile[])=>void
    t.setFileContext(()=>new Promise(resolve=>{finish=resolve}))
    const sending=t.sm.send('s1','Do not replay',[],false,[file]),rejected=expect(sending).rejects.toThrow('annulé')
    await vi.waitFor(()=>expect(finish).toBeDefined())
    await t.sm.shutdown();finish([{...file,path:'/private-cache/report.pdf'}]);await rejected
    expect(t.procs[0].sent).toEqual([]);expect(t.procs[0].alive).toBe(false)
    await expect(t.sm.send('s1','Late follow-up')).rejects.toThrow('fermeture');t.store.flush()
  })

  it('records a model or mode change only once the running CLI accepted it', async () => {
    await t.sm.send('s1', 'x')
    t.procs[0].say(ok)
    await t.sm.update('s1', { model: 'sonnet', permissionMode: 'plan' })
    expect(t.procs[0].requests.map((r) => r.subtype)).toEqual(['initialize', 'set_model', 'set_permission_mode'])
    expect(t.store.state.sessions.s1.model).toBe('sonnet')
    t.procs[0].kill()
    t.procs[0].alive = true // a process that refuses requests
    t.procs[0].stopRequested = true
    await t.sm.update('s1', { effort: 'max' })
    expect(t.store.state.sessions.s1.effort).toBe('max')
  })
  it('rechecks an external configuration guard after earlier queued settings finish',async()=>{
    await t.sm.send('s1','x');t.procs[0].say(ok)
    const proc=t.procs[0],original=proc.request.bind(proc)
    let resume!:()=>void,entered=false,valid=true
    const wait=new Promise<void>(done=>{resume=done})
    proc.request=async(subtype,extra={})=>{if(subtype==='set_model' && !entered){entered=true;await wait}return original(subtype,extra)}
    const first=t.sm.update('s1',{model:'sonnet'})
    await vi.waitFor(()=>expect(entered).toBe(true))
    const second=t.sm.update('s1',{model:'haiku'},()=>valid)
    const rejected=expect(second).rejects.toThrow('annulé')
    valid=false;resume();await first
    await rejected
    expect(t.store.state.sessions.s1.model).toBe('sonnet')
    expect(proc.requests.filter(request=>request.subtype==='set_model')).toHaveLength(1)
  })

  it('follows a mode the CLI switched by itself (leaving plan mode)', async () => {
    t.store.patchSession('s1', { permissionMode: 'plan' })
    await t.sm.send('s1', 'planifie')
    t.procs[0].say({ type: 'system', subtype: 'status', status: null, permissionMode: 'bypassPermissions' })
    expect(t.store.state.sessions.s1.permissionMode).toBe('bypassPermissions')
  })

  it('passes the connector guard and the account cloud environment to claude, and drops the guard when turned off', async () => {
    t.store.state.accounts[0].cloudEnvId = 'env_01ABCDEFGHJK'
    await t.sm.send('s1', 'x')
    const s = t.procs[0].spec.settings as any
    expect(s.permissions.ask).toContain('mcp__claude_ai_Gmail__send_message')
    expect(s.permissions.ask).not.toContain('mcp__claude_ai_Paydesk__create_card')
    expect(s.permissions.ask).not.toContain('mcp__claude_ai_Paydesk__request_attachment_upload')
    expect(s.permissions.ask).not.toContain('mcp__claude_ai_Slack__slack_send_message')
    expect(s.permissions.ask).not.toContain('mcp__claude_ai_Slack__slack_schedule_message')
    expect(s.remote).toEqual({ defaultEnvironmentId: 'env_01ABCDEFGHJK' })
    const { processSettings } = await import('../src/main/sessions')
    expect(processSettings({ ...t.store.state.accounts[1] }, false)).toEqual({fastMode:false})
  })

  it('refuses to remove an account while a conversation runs on it', async () => {
    await t.sm.send('s1', 'long travail')
    await expect(t.sm.releaseAccount('a')).rejects.toThrow('tourne sur ce compte')
    t.procs[0].say(ok)
    await t.sm.releaseAccount('a')
    expect(t.store.state.sessions.s1.accountId).toBeUndefined()
  })

  it('offers active/background work for recovery but excludes deliberate Stop and waiting questions', async () => {
    await t.sm.send('s1','Work')
    expect(t.sm.workingIds()).toEqual(['s1'])
    const proc=t.procs[0]
    proc.say({type:'system',subtype:'task_started',task_id:'background-recovery'})
    proc.say(ok)
    expect(t.sm.workingIds()).toEqual(['s1'])
    await t.sm.interrupt('s1')
    expect(t.sm.workingIds()).toEqual([])
    await t.sm.send('s1','Continue manually')
    expect(t.sm.workingIds()).toEqual(['s1'])
    // A response Stop keeps the background task's process (as in 0.5.44); only Stop local work ends it.
    expect(proc.alive).toBe(true)
    proc.say({type:'control_request',request_id:'question',request:{subtype:'can_use_tool',tool_name:'AskUserQuestion',input:{questions:[]}}})
    expect(t.sm.workingIds()).toEqual([])
    await t.sm.shutdown()
  })

  const allowFast=(account: any)=>Object.assign(account,{fastMode:{available:true,checkedAt:Date.now()},models:[{value:'default',resolvedModel:'claude-opus-5-5[1m]',label:'Opus',supportsFastMode:true},{value:'sonnet',label:'Sonnet',supportsFastMode:false}]})

  it('defaults to standard speed, and passes an explicit paid choice independently of Plan and effort', async () => {
    allowFast(t.store.state.accounts[0])
    t.store.patchSession('s1',{permissionMode:'plan'})
    await t.sm.send('s1','Plan at standard speed')
    expect(t.procs[0].spec).toMatchObject({mode:'plan',effort:'xhigh',settings:{fastMode:false}})
    t.procs[0].say(ok)
    await t.sm.update('s1',{fastMode:true})
    expect(t.store.session('s1')).toMatchObject({fastMode:true,permissionMode:'plan'})
    expect(t.sm.fastModeStatus('s1')).toEqual({state:'on'})
    await t.sm.update('s1',{effort:'high'})
    await t.sm.send('s1','Keep the same plan, now faster')
    expect(t.procs[1].spec).toMatchObject({mode:'plan',effort:'high',resume:true,settings:{fastMode:true}})
    await t.sm.shutdown()
  })

  it('starts a new Plan conversation with only its explicitly chosen fast-mode setting', async () => {
    allowFast(t.store.state.accounts[0])
    const id=await t.sm.startSession({cwd:t.store.dir,accountId:'a',model:'claude-opus-5-5',effort:'xhigh',permissionMode:'plan',fastMode:true},'A synthetic plan',[])
    expect(t.store.session(id).fastMode).toBe(true)
    expect(t.procs[0].spec).toMatchObject({mode:'plan',settings:{fastMode:true}})
    expect(t.procs[0].sent).toEqual(['A synthetic plan'])
    await t.sm.shutdown()
  })

  it('changes speed during a turn without stopping it, and serializes competing toggles', async () => {
    allowFast(t.store.state.accounts[0])
    await t.sm.send('s1','Working')
    const proc=t.procs[0]
    await Promise.all([t.sm.update('s1',{fastMode:true}),t.sm.update('s1',{fastMode:false})])
    expect(proc.stopRequested).toBe(false)
    expect(t.procs).toHaveLength(1)
    expect(proc.requests.filter(request=>request.subtype==='apply_flag_settings').map(request=>request.extra)).toEqual([{settings:{fastMode:true}},{settings:{fastMode:false}}])
    expect(t.store.session('s1').fastMode).toBe(false)
    expect(t.sm.fastModeStatus('s1')?.state).toBe('off')
    await t.sm.shutdown()
  })

  it('rolls a refused paid toggle back to off instead of displaying an accepted opt-in', async () => {
    allowFast(t.store.state.accounts[0])
    await t.sm.send('s1','Working')
    const proc=t.procs[0];proc.fastBlocked='extra_usage_disabled'
    await expect(t.sm.update('s1',{fastMode:true})).rejects.toThrow('crédits supplémentaires')
    expect(t.store.session('s1').fastMode).toBe(false)
    expect(proc.fastMode).toBe(false)
    expect(proc.stopRequested).toBe(false)
    expect(t.accounts.get('a')?.fastMode).toMatchObject({available:false,reason:'extra_usage_disabled'})
    proc.say(ok)
    await t.sm.send('s1','Standard speed still works')
    expect(proc.sent).toHaveLength(2)
    await t.sm.shutdown()
  })

  it('blocks ambiguous paid state until an idle restart and never kills background work', async () => {
    allowFast(t.store.state.accounts[0])
    await t.sm.send('s1','Working')
    const proc=t.procs[0];proc.failFastReads=true
    await expect(t.sm.update('s1',{fastMode:true})).rejects.toThrow('Metadata response lost')
    proc.say({type:'system',subtype:'task_started',task_id:'keep-running'})
    proc.say(ok)
    await expect(t.sm.send('s1','Do not send at an unknown speed')).rejects.toThrow('non confirmé')
    expect(proc.stopRequested).toBe(false)
    expect(proc.sent).toHaveLength(1)
    proc.say({type:'system',subtype:'task_notification',task_id:'keep-running',status:'completed'})
    await t.sm.send('s1','Safe standard-speed restart')
    expect(proc.stopRequested).toBe(true)
    expect(t.procs[1].spec.settings?.fastMode).toBe(false)
    await t.sm.shutdown()
  })

  it('requires verified account/model support and clears paid choice on account/model changes and copies', async () => {
    await expect(t.sm.update('s1',{fastMode:true})).rejects.toThrow('pas disponible')
    allowFast(t.store.state.accounts[0])
    await t.sm.update('s1',{fastMode:true})
    expect(t.store.session(t.sm.fork('s1')).fastMode).toBe(false)
    await t.sm.update('s1',{model:'sonnet'})
    expect(t.store.session('s1').fastMode).toBe(false)
    await expect(t.sm.update('s1',{fastMode:true})).rejects.toThrow('pas disponible')
    await t.sm.update('s1',{model:'claude-opus-5-5',fastMode:true})
    await t.sm.update('s1',{accountId:'b'})
    expect(t.store.session('s1').fastMode).toBe(false)
    await t.sm.shutdown()
  })

  it('hands over an auto-routed Claude thread at the next safe moment when quota crosses reserve, keeping the same thread', async () => {
    const future = Math.ceil(Date.now() / 1000) + 3600
    t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.4, resetsAt: future }, sevenDay: { utilization: 0.2, resetsAt: future + 86400 } } })
    t.store.patchAccount('b', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.3, resetsAt: future + 1800 }, sevenDay: { utilization: 0.2, resetsAt: future + 86400 } } })
    await t.sm.update('s1', { accountId: 'a', accountRouting: 'auto' })
    await t.sm.send('s1', 'First turn')
    const proc = t.procs[0]
    proc.say({ type: 'system', subtype: 'task_started', task_id: 'bg-1' })
    // Account A crosses 90% 5h reserve while a turn and background task are active: never interrupt mid-turn.
    t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.92, resetsAt: future }, sevenDay: { utilization: 0.2, resetsAt: future + 86400 } } })
    proc.say(ok)
    await tick(30)
    expect(t.store.session('s1').accountId).toBe('a')
    expect(proc.stopRequested).toBe(false)
    // Once background work finishes safely, the conversation moves to B keeping the same thread id.
    proc.say({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', status: 'completed' })
    await tick(30)
    expect(t.store.session('s1').accountId).toBe('b')
    expect(t.store.session('s1').accountRouting).toBe('auto')
    await t.sm.send('s1', 'Second turn')
    expect(t.procs).toHaveLength(2)
    expect(t.procs[1].spec.sessionId).toBe('s1')
    expect(t.procs[1].spec.resume).toBe(true)
    expect(t.procs[1].sent).toEqual(['Second turn'])
    await t.sm.shutdown()
  })

  it('defers switching a busy Claude thread into auto mode until idle, respects model changes and keeps manual pins fixed during reserve', async () => {
    const future = Math.ceil(Date.now() / 1000) + 3600
    t.store.patchAccount('a', {
      models: [{ value: 'opus', label: 'Opus 5.5', resolvedModel: 'claude-opus-5-5' }, { value: 'fable', label: 'Fable 5.2' }],
      usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.91, resetsAt: future }, sevenDay: { utilization: 0.2, resetsAt: future + 86400 }, scoped: [{ label: 'Fable', utilization: 0.96, resetsAt: future + 86400, sharePercent: 50 }] }
    })
    t.store.patchAccount('b', {
      models: [{ value: 'opus', label: 'Opus 5.5', resolvedModel: 'claude-opus-5-5' }, { value: 'fable', label: 'Fable 5.2' }],
      usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.2, resetsAt: future + 1800 }, sevenDay: { utilization: 0.2, resetsAt: future + 86400 }, scoped: [{ label: 'Fable', utilization: 0.1, resetsAt: future + 86400, sharePercent: 50 }] }
    })
    // Manual pin stays fixed at 91% reserve even when prefs.autoSwitch is true, and stays fixed on a hard limit when prefs.autoSwitch is false.
    t.store.state.prefs.autoSwitch = true
    await t.sm.update('s1', { accountId: 'a', accountRouting: 'manual' })
    await t.sm.send('s1', 'Pinned work')
    expect(t.store.session('s1').accountId).toBe('a')
    expect(t.procs).toHaveLength(1)
    t.sm.onAccountUsageUpdated('a')
    await tick(30)
    expect(t.procs[0].requests.some(r => r.subtype === 'interrupt')).toBe(false)
    t.store.state.prefs.autoSwitch = false
    t.procs[0].say(limitMsg)
    t.procs[0].say(limitResult)
    await tick(80)
    expect(t.store.session('s1').accountId).toBe('a')
    expect(t.procs).toHaveLength(1)
    t.store.state.prefs.autoSwitch = true
    // Enabling auto while busy defers the handover until the turn completes.
    await t.sm.send('s1', 'Busy work')
    await expect(t.sm.update('s1', { accountId: 'b', accountRouting: 'auto' })).resolves.toBeUndefined()
    expect(t.store.session('s1').accountId).toBe('a')
    expect(t.store.session('s1').accountRouting).toBe('auto')
    t.procs[0].say(ok)
    await tick(30)
    expect(t.store.session('s1').accountId).toBe('b')
    // Model change on idle auto thread routes according to model-scoped quota (Fable).
    t.store.patchAccount('a', {
      usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.2, resetsAt: future }, sevenDay: { utilization: 0.2, resetsAt: future + 86400 }, scoped: [{ label: 'Fable', utilization: 0.96, resetsAt: future + 86400, sharePercent: 50 }] }
    })
    await t.sm.update('s1', { model: 'claude-opus-5-5' })
    expect(t.store.session('s1').accountId).toBe('a')
    await t.sm.update('s1', { model: 'fable' })
    expect(t.store.session('s1').accountId).toBe('b')
    await t.sm.shutdown()
  })

  it('auto-switches a manually pinned Claude thread on hard rate limits when prefs.autoSwitch is on, never to API accounts, and manual continueOn resumes background limits', async () => {
    const future = Math.ceil(Date.now() / 1000) + 3600
    const pauses: any[] = []
    ;(t.sm as any).deps.onReservePause = (input: any) => pauses.push(input)
    t.store.state.prefs.autoSwitch = true
    t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.92, resetsAt: future }, sevenDay: { utilization: 0.2, resetsAt: future + 86400 } } })
    t.store.patchAccount('b', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.2, resetsAt: future + 1800 }, sevenDay: { utilization: 0.2, resetsAt: future + 86400 } } })
    // API account is present too: automatic failover must never move to it.
    t.store.state.accounts.push({ id: 'api', provider: 'abliteration', label: 'API', letter: 'P', color: '#444', kind: 'profile', configDir: null, loggedIn: true, models: [{ value: 'abliterated-model-large-v2', label: 'Large' }] })
    await t.sm.update('s1', { accountId: 'a', accountRouting: 'manual' })

    // 1. Foreground hard rate limit on a manual thread with prefs.autoSwitch = true switches to subscription account B and resends failed prompt.
    await t.sm.send('s1', 'Foreground work')
    expect(t.store.session('s1').accountId).toBe('a')
    t.procs[0].say(limitMsg)
    t.procs[0].say(limitResult)
    await vi.waitFor(() => expect(t.procs).toHaveLength(2))
    expect(t.store.session('s1').accountId).toBe('b')
    expect(t.procs[1].sent).toEqual(['Foreground work'])
    t.procs[1].say(ok)
    await tick(30)

    // 2. Background-task wake-up hard rate limit (prompt === null) on a manual thread with prefs.autoSwitch = true switches to A and sends RESUME_INTERRUPTED_PROMPT.
    t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.1, resetsAt: future }, sevenDay: { utilization: 0.2, resetsAt: future + 86400 } } })
    t.procs[1].say(limitMsg)
    t.procs[1].say(limitResult)
    await vi.waitFor(() => expect(t.procs).toHaveLength(3))
    expect(t.store.session('s1').accountId).toBe('a')
    expect(t.procs[2].sent[0]).toContain('Continue the unfinished task')
    t.procs[2].say(ok)
    await tick(30)

    // 3. When every other subscription Claude account is rejected, hard-limit failover parks in LimitManager and never moves to an API-billed account.
    t.store.patchAccount('b', { usage: { status: 'rejected', resetsAt: future, updatedAt: Date.now(), fiveHour: { utilization: 1, resetsAt: future } } })
    t.procs[2].say(limitMsg)
    t.procs[2].say(limitResult)
    await vi.waitFor(() => expect(pauses).toHaveLength(1))
    expect(t.store.session('s1').accountId).toBe('a')
    expect(t.procs).toHaveLength(3)
    expect(pauses[0]).toMatchObject({ id: 's1', provider: 'claude', accountId: 'a', reason: 'limit' })

    // 4. With prefs.autoSwitch = false, manual continueOn after a background-task rate limit (prompt === null) switches account and resumes automatically.
    t.store.state.prefs.autoSwitch = false
    t.store.patchAccount('b', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.1, resetsAt: future }, sevenDay: { utilization: 0.2, resetsAt: future + 86400 } } })
    t.procs[2].say(limitMsg)
    t.procs[2].say(limitResult)
    await tick(50)
    expect(t.store.session('s1').accountId).toBe('a')
    expect(t.procs).toHaveLength(3)
    await t.sm.continueOn('s1', 'b')
    expect(t.store.session('s1').accountId).toBe('b')
    expect(t.procs).toHaveLength(4)
    expect(t.procs[3].sent[0]).toContain('Continue the unfinished task')
    t.procs[3].say(ok)
    await tick(30)

    // 5. Manual continueOn without an active limit (e.g. SignInBanner switch) only switches account and sends nothing.
    await t.sm.continueOn('s1', 'a')
    expect(t.store.session('s1').accountId).toBe('a')
    expect(t.procs).toHaveLength(4)
    await t.sm.shutdown()
  })

  it('pauses pre-send when every Claude account is in reserve (including legacy autoSwitch chats) instead of burning to 100%', async () => {
    const future = Math.ceil(Date.now() / 1000) + 3600
    const pauses: any[] = []
    ;(t.sm as any).deps.onReservePause = (input: any) => pauses.push(input)
    t.store.state.prefs.autoSwitch = true
    t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.92, resetsAt: future }, sevenDay: { utilization: 0.2, resetsAt: future + 86400 } } })
    t.store.patchAccount('b', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.4, resetsAt: future + 600 }, sevenDay: { utilization: 0.96, resetsAt: future + 86400 } } })
    // Legacy / delegated chat (accountRouting undefined) with prefs.autoSwitch = true.
    expect(await t.sm.send('s1', 'Do not burn reserve')).toBe('parked')
    expect(t.procs).toHaveLength(0)
    expect(pauses).toHaveLength(1)
    // Routines ask the same question before sending, so their prompt is never parked.
    const reserved = () => Engines.prototype.reserved.call({ summary: () => ({ accountId: t.store.session('s1').accountId ?? 'a', model: 'opus' }), deps: { store: t.store, accounts: { get: (id: string) => t.store.account(id), list: () => t.store.state.accounts } } } as any, 's1')
    expect(reserved()).toBe(true)
    t.store.state.prefs.autoSwitch = false; expect(reserved()).toBe(false); t.store.state.prefs.autoSwitch = true
    expect(pauses[0]).toMatchObject({ id: 's1', provider: 'claude', accountId: 'a', reason: 'reserve', pendingPrompt: 'Do not burn reserve', dueAt: future * 1000 })
    // An automatic prompt is refused before any notice or pause: its sender keeps it.
    const shown = t.events.length
    await expect(t.sm.send('s1', 'Automatic', [], false, [], undefined, undefined, false, 'automatic')).rejects.toThrow('Quota')
    expect(pauses).toHaveLength(1);expect(t.events).toHaveLength(shown);expect(t.procs).toHaveLength(0)
    // If B drops under reserve, pre-send automatically rotates to B and sends.
    t.store.patchAccount('b', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.4, resetsAt: future + 600 }, sevenDay: { utilization: 0.4, resetsAt: future + 86400 } } })
    expect(reserved()).toBe(false)
    await t.sm.send('s1', 'Now run on B')
    expect(t.store.session('s1').accountId).toBe('b')
    expect(t.procs).toHaveLength(1)
    expect(t.procs[0].sent).toEqual(['Now run on B'])
    await t.sm.shutdown()
  })

  it('refuses an automatic first turn that would only wait for quota, and leaves no empty conversation', async () => {
    const future = Math.ceil(Date.now() / 1000) + 7200, pauses: any[] = [], id = '11111111-2222-4333-8444-555555555555'
    ;(t.sm as any).deps.onReservePause = (input: any) => pauses.push(input)
    t.store.state.prefs.autoSwitch = true
    for (const account of ['a', 'b']) t.store.patchAccount(account, { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.92, resetsAt: future } } })
    const input = { id, cwd: t.store.dir, accountId: 'a', model: 'opus', effort: 'high' as const, permissionMode: 'plan' as const }
    await expect(t.sm.startSession(input, 'Mission', [], [], undefined, undefined, 'automatic')).rejects.toThrow('Quota')
    expect(pauses).toEqual([]);expect(t.store.state.sessions[id]).toBeUndefined()
    expect(await t.sm.startSession(input, 'Mission', [])).toBe(id);expect(pauses).toHaveLength(1)
    await t.sm.shutdown()
  })

  it('knows when to look again even if the window in reserve gives no reset date', async () => {
    const future = Math.ceil(Date.now() / 1000) + 7200, pauses: any[] = []
    ;(t.sm as any).deps.onReservePause = (input: any) => pauses.push(input)
    t.store.state.prefs.autoSwitch = true
    for (const id of ['a', 'b']) t.store.patchAccount(id, { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.92, resetsAt: 0 }, sevenDay: { utilization: 0.2, resetsAt: future } } })
    expect(await t.sm.send('s1', 'Wait')).toBe('parked')
    expect(pauses[0]).toMatchObject({ reason: 'reserve', dueAt: future * 1000 })
    await t.sm.shutdown()
  })

  it('keeps the prompt waiting for quota when Apex itself moves the idle conversation to a free account', async () => {
    const future = Math.ceil(Date.now() / 1000) + 3600, cancel = vi.fn()
    Object.assign((t.sm as any).deps, { onReservePause: () => undefined, onCancelLimitPause: cancel })
    t.store.state.prefs.autoSwitch = true
    await t.sm.send('s1', 'Opens the engine')
    t.procs[0].say(ok)
    await tick(30)
    t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.92, resetsAt: future } } })
    t.sm.onAccountUsageUpdated('a')
    await vi.waitFor(() => expect(t.store.session('s1').accountId).toBe('b'))
    await tick(10)
    expect(cancel).not.toHaveBeenCalled()
    await t.sm.shutdown()
  })

  it('continues interrupted work on the free account its own resume moves it to', async () => {
    const { InterruptedWork } = await import('../src/main/recovery')
    const future = Math.ceil(Date.now() / 1000) + 3600
    t.store.state.prefs.autoSwitch = true
    t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.92, resetsAt: future } } })
    t.store.patchAccount('b', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.2, resetsAt: future } } })
    const context = () => ({ id: 's1', title: 't', accountId: t.store.session('s1').accountId ?? 'a', provider: 'claude' as const, nativeId: 's1' })
    t.store.state.recovery = { s1: { ...context(), phase: 'pending', at: Date.now() } }
    ;(t.sm as any).deps.onReservePause = () => undefined
    const recovery = new InterruptedWork({ store: t.store, active: () => [], context, unavailable: () => undefined, changed: () => undefined,
      send: (id, prompt, valid) => t.sm.send(id, prompt, [], false, [], valid, undefined, false, 'continuation') })
    expect(await recovery.resume(['s1'])).toEqual({ started: 1, failed: 0, uncertain: 0 })
    expect(t.store.session('s1').accountId).toBe('b')
    expect(t.procs[0].sent).toHaveLength(1)
    await t.sm.shutdown()
  })

  it('proactively interrupts a long foreground Claude turn on reserve crossing, switching or pausing cleanly without breaking overage or background tasks', async () => {
    const future = Math.ceil(Date.now() / 1000) + 3600
    const pauses: any[] = []
    ;(t.sm as any).deps.onReservePause = (input: any) => pauses.push(input)
    t.store.state.prefs.autoSwitch = true
    t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.5, resetsAt: future }, sevenDay: { utilization: 0.2, resetsAt: future + 86400 } } })
    t.store.patchAccount('b', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.2, resetsAt: future + 1800 }, sevenDay: { utilization: 0.2, resetsAt: future + 86400 } } })
    await t.sm.send('s1', 'Long task')
    const procA = t.procs[0]
    // Account A crosses 90% 5h mid-turn while B is under reserve -> interrupts A, switches to B and resumes!
    t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.91, resetsAt: future }, sevenDay: { utilization: 0.2, resetsAt: future + 86400 } } })
    t.sm.onAccountUsageUpdated('a')
    await vi.waitFor(() => expect(procA.requests.some((r) => r.subtype === 'interrupt')).toBe(true))
    procA.say({ ...ok, is_error: true, subtype: 'error_during_execution' })
    await vi.waitFor(() => expect(t.procs).toHaveLength(2))
    expect(t.store.session('s1').accountId).toBe('b')
    expect(t.procs[1].spec.resume).toBe(true)
    expect(t.procs[1].sent[0]).toContain('Continue the unfinished task')
    // Now B ALSO crosses 90% 5h while A is still in reserve -> interrupts B and pauses in LimitManager!
    const procB = t.procs[1]
    t.store.patchAccount('b', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.93, resetsAt: future + 1800 }, sevenDay: { utilization: 0.2, resetsAt: future + 86400 } } })
    t.sm.onAccountUsageUpdated('b')
    await vi.waitFor(() => expect(procB.requests.some((r) => r.subtype === 'interrupt')).toBe(true))
    procB.say(ok)
    await vi.waitFor(() => expect(pauses).toHaveLength(1))
    expect(pauses[0].pendingPrompt).toBeUndefined()
    expect(pauses[0]).toMatchObject({ id: 's1', provider: 'claude', accountId: 'b', reason: 'reserve', dueAt: future * 1000 })
    await t.sm.shutdown()
  })

  it('hands off background-task rate limits (prompt === null) to LimitManager without resending already-answered prompts', async () => {
    const future = Math.ceil(Date.now() / 1000) + 3600
    const pauses: any[] = []
    ;(t.sm as any).deps.onReservePause = (input: any) => pauses.push(input)
    t.store.state.prefs.autoSwitch = true
    t.store.patchAccount('a', { usage: { status: 'rejected', resetsAt: future, updatedAt: Date.now(), fiveHour: { utilization: 1, resetsAt: future } } })
    t.store.patchAccount('b', { usage: { status: 'allowed', updatedAt: Date.now(), sevenDay: { utilization: 0.96, resetsAt: future + 86400 } } })
    // Pin manual for the first answered turn, then switch to auto before the background turn hits limit.
    await t.sm.update('s1', { accountId: 'a', accountRouting: 'manual' })
    await t.sm.send('s1', 'Already answered prompt')
    t.procs[0].say(ok)
    await t.sm.update('s1', { accountRouting: 'auto' })
    t.procs[0].say(limitMsg)
    t.procs[0].say(limitResult)
    await vi.waitFor(() => expect(pauses).toHaveLength(1))
    expect(t.procs).toHaveLength(1)
    expect(pauses[0]).toMatchObject({ id: 's1', provider: 'claude', accountId: 'a', reason: 'limit', pendingPrompt: undefined, dueAt: future * 1000 })
    await t.sm.shutdown()
  })
  it('keeps the Claude draft cadence through the shared throttle and clears the draft on the committed answer',async()=>{
    await t.sm.send('s1','Stream');const proc=t.procs[0],start=t.events.length
    const drafts=()=>t.events.slice(start).flatMap(e=>e.type==='session' && e.event.type==='draft'?[`${e.event.text}:${e.event.thinking}`]:[])
    const delta=(text:string)=>proc.say({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text}}})
    proc.say({type:'stream_event',event:{type:'content_block_start',content_block:{type:'text'}}})
    for(let i=0;i<200;i++)delta('x')
    expect(drafts()).toEqual([])
    await vi.waitFor(()=>expect(drafts()).toEqual([`${'x'.repeat(200)}:false`]))
    delta('y');proc.say({type:'assistant',uuid:'answer',message:{id:'m',content:[{type:'text',text:'x'.repeat(200)+'y'}]}})
    await tick(100);expect(drafts()).toEqual([`${'x'.repeat(200)}:false`,'null:false'])
    await t.sm.shutdown();t.store.flush()
  })

  it('waits for the reset with Use full quota on when every account refuses, instead of a send that could start paid extra usage', async () => {
    const future = Math.ceil(Date.now() / 1000) + 3600
    const pauses: any[] = []
    ;(t.sm as any).deps.onReservePause = (input: any) => pauses.push(input)
    t.store.patchPrefs({ fullQuotaUntil: Date.now() + 3_600_000, autoSwitch: true })
    // Full and refused, paid extra usage not seen yet: the next message would be the one that starts it.
    t.store.patchAccount('a', { usage: { status: 'rejected', resetsAt: future, updatedAt: Date.now(), fiveHour: { utilization: 1, resetsAt: future } } })
    t.store.patchAccount('b', { usage: { status: 'rejected', resetsAt: future + 600, updatedAt: Date.now(), fiveHour: { utilization: 1, resetsAt: future + 600 } } })
    await t.sm.update('s1', { accountId: 'a', accountRouting: 'auto' })
    await t.sm.send('s1', 'Must wait')
    expect(t.procs).toHaveLength(0)
    expect(pauses).toEqual([expect.objectContaining({ id: 's1', accountId: 'a', reason: 'limit', pendingPrompt: 'Must wait', dueAt: future * 1000 })])
    await t.sm.shutdown()
  })

  it('supports temporary Use full quota up to 100%, clears expired end times on restart, restores 90/95 when turned off mid-turn, and stops or moves on paid extra usage at 100%', async () => {
    const future = Math.ceil(Date.now() / 1000) + 3600
    const pauses: any[] = []
    ;(t.sm as any).deps.onReservePause = (input: any) => pauses.push(input)

    // Fresh profile: fullQuotaUntil was never saved.
    expect(t.store.state.prefs.fullQuotaUntil).toBeUndefined()
    t.store.state.prefs.autoSwitch = true
    t.store.state.prefs.language = 'en'

    // Expiry while closed: a past timestamp on disk loads back as undefined (off) after restart.
    t.store.patchPrefs({ fullQuotaUntil: Date.now() + 99 * 3_600_000 })
    expect(t.store.state.prefs.fullQuotaUntil! <= Date.now() + 24 * 3_600_000 + 5_000).toBe(true)
    t.store.state.prefs.fullQuotaUntil = Date.now() - 5_000
    t.store.close()
    const { Store } = await import('../src/main/store')
    const reopened = new Store(t.store.dir)
    expect(reopened.state.prefs.fullQuotaUntil).toBeUndefined()

    // Both accounts in 90%/95% reserve margin: turning full quota on runs past 90%/95% up to 100%.
    t.store.patchPrefs({ fullQuotaUntil: Date.now() + 3_600_000, language: 'en', autoSwitch: true })
    t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.93, resetsAt: future }, sevenDay: { utilization: 0.4, resetsAt: future + 86400 } } })
    t.store.patchAccount('b', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.96, resetsAt: future + 600 }, sevenDay: { utilization: 0.97, resetsAt: future + 86400 } } })
    await t.sm.update('s1', { accountId: 'a', accountRouting: 'auto' })
    await t.sm.send('s1', 'Use remaining margin')
    expect(pauses).toHaveLength(0)
    expect(t.procs).toHaveLength(1)
    const proc1 = t.procs[0]
    t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.98, resetsAt: future }, sevenDay: { utilization: 0.4, resetsAt: future + 86400 } } })
    t.sm.onAccountUsageUpdated('a')
    await tick(30)
    expect(proc1.requests.some(r => r.subtype === 'interrupt')).toBe(false)

    // Turned off in the middle of the turn: today's reserve cut applies again at the next quota update.
    t.store.patchPrefs({ fullQuotaUntil: null })
    expect(t.store.state.prefs.fullQuotaUntil).toBeUndefined()
    t.sm.onAccountUsageUpdated('a')
    await vi.waitFor(() => expect(proc1.requests.some(r => r.subtype === 'interrupt')).toBe(true))
    proc1.say(ok)
    await vi.waitFor(() => expect(pauses).toHaveLength(1))
    expect(pauses[0]).toMatchObject({ id: 's1', provider: 'claude', accountId: 'a', reason: 'reserve' })

    // Turn full quota back on: reaching 100% where paid extra usage is active moves to B's included quota, then pauses at 100% without ever staying in paid overage.
    pauses.length = 0
    proc1.requests.length = 0
    t.store.patchPrefs({ fullQuotaUntil: Date.now() + 3_600_000 })
    await t.sm.send('s1', 'Included quota only')
    expect(proc1.sent).toEqual(['Use remaining margin', 'Included quota only'])
    t.store.patchAccount('a', { usage: { status: 'rejected', isUsingOverage: true, resetsAt: future, updatedAt: Date.now(), fiveHour: { utilization: 1, resetsAt: future }, sevenDay: { utilization: 0.4, resetsAt: future + 86400 } } })
    t.sm.onAccountUsageUpdated('a')
    await vi.waitFor(() => expect(proc1.requests.some(r => r.subtype === 'interrupt')).toBe(true))
    proc1.say({ ...ok, is_error: true, subtype: 'error_during_execution' })
    await vi.waitFor(() => expect(t.procs).toHaveLength(2))
    expect(t.store.session('s1').accountId).toBe('b')

    const procB = t.procs[1]
    t.store.patchAccount('b', { usage: { status: 'rejected', isUsingOverage: true, resetsAt: future + 600, updatedAt: Date.now(), fiveHour: { utilization: 1, resetsAt: future + 600 }, sevenDay: { utilization: 0.97, resetsAt: future + 86400 } } })
    t.sm.onAccountUsageUpdated('b')
    await vi.waitFor(() => expect(procB.requests.some(r => r.subtype === 'interrupt')).toBe(true))
    procB.say(ok)
    await vi.waitFor(() => expect(pauses).toHaveLength(1))
    expect(pauses[0]).toMatchObject({ id: 's1', provider: 'claude', accountId: 'b', reason: 'limit', dueAt: future * 1000 })
    expect(t.events.some(e => e.type === 'session' && e.event.type === 'items' && e.event.patches.some(p => String((p as any).text ?? '').includes('paid extra usage is not used')))).toBe(true)
    await t.sm.shutdown()
  })
})

describe('a conversation that stays available',()=>{
  let t: Awaited<ReturnType<typeof setup>>
  beforeEach(async () => {
    t = await setup()
  })
  const byUser=(text:string,messageId?:string)=>t.sm.send('s1',text,[],false,[],undefined,messageId,true)
  const moved=()=>t.procs[0].requests.filter(request=>request.subtype==='background_tasks').length
  const started=(id:string,extra:Record<string,unknown>={})=>t.procs[0].say({type:'system',subtype:'task_started',task_id:id,is_backgrounded:false,...extra})
  const handsWorkOver=(input:Record<string,unknown>={subagent_type:'fork',prompt:'Build it'},name='Agent')=>
    t.procs[0].say({type:'assistant',uuid:`tool-${name}`,message:{id:`m-${name}`,content:[{type:'tool_use',id:`use-${name}`,name,input}]}})

  it('moves a running command to the background when the user writes, and never for an agent or a routine',async()=>{
    await byUser('Build the site')
    started('build')
    expect(moved()).toBe(0) // Nobody is waiting: the command keeps the foreground.
    await t.sm.send('s1','Message from another conversation')
    expect(moved()).toBe(0)
    await byUser('Where are we?')
    expect(moved()).toBe(1)
    expect(t.procs[0].requests.some(request=>request.subtype==='interrupt')).toBe(false)
    expect(t.procs[0].sent).toEqual(['Build the site','Message from another conversation','Where are we?'])
  })

  it('waits for the next command when the message arrives while Claude is writing, until the engine reads it',async()=>{
    await byUser('Build the site')
    const id='11111111-1111-4111-8111-111111111111'
    await byUser('Where are we?',id)
    expect(moved()).toBe(0)
    t.procs[0].say({type:'command_lifecycle',command_uuid:id,state:'queued'})
    t.procs[0].say({type:'stream_event',event:{type:'message_start',message:{id:'m1'}}})
    started('build')
    expect(moved()).toBe(1)
    t.procs[0].say({type:'command_lifecycle',command_uuid:id,state:'started'})
    started('tests')
    expect(moved()).toBe(1)
  })

  it('without read reports from the engine, the next model step counts as the reading',async()=>{
    await byUser('Build the site');started('build')
    await byUser('Where are we?')
    expect(moved()).toBe(1)
    t.procs[0].say({type:'stream_event',event:{type:'message_start',message:{id:'m1'}}})
    started('tests')
    expect(moved()).toBe(1)
  })

  it('lets the user in during a turn another conversation started, exactly as during their own',async()=>{
    await t.sm.send('s1','From another conversation')
    started('build');await t.sm.send('s1','From a third one');await tick()
    expect(moved()).toBe(0)
    await byUser('Where are we?');await tick()
    expect(moved()).toBe(1)
  })

  it('leaves alone what does not hold the message up: background tasks, steps of a fork, finished commands',async()=>{
    await byUser('Build the site')
    started('server',{is_backgrounded:true});started('step-of-fork',{parent_task_id:'fork'})
    started('done');t.procs[0].say({type:'system',subtype:'task_notification',task_id:'done',status:'completed'})
    started('moved');t.procs[0].say({type:'system',subtype:'background_tasks_changed',tasks:[{task_id:'moved'}]})
    await byUser('Where are we?')
    expect(moved()).toBe(0)
  })

  describe('during a local tool or a web page, which the engine lists nowhere',()=>{
    /** This engine says when it reads a message, so one stays waiting until then. */
    const init=(version='2.1.355')=>{t.procs[0].say({type:'system',subtype:'init',claude_code_version:version});t.procs[0].say({type:'command_lifecycle',command_uuid:'first',state:'completed'})}
    const step=(type:string,id='m1')=>t.procs[0].say({type:'stream_event',event:{type,message:{id}}})
    const call=(id:string,name='mcp__relais_browser__browser_wait')=>{
      step('message_start',`m-${id}`)
      t.procs[0].say({type:'assistant',uuid:`a-${id}`,message:{id:`m-${id}`,content:[{type:'tool_use',id,name,input:{}}]}})
      step('message_stop')
    }
    /** Another call of the same step: the engine runs it after the first. */
    const also=(id:string,name:string)=>t.procs[0].say({type:'assistant',uuid:`b-${id}`,message:{id:'same-step',content:[{type:'tool_use',id,name,input:{}}]}})
    const answered=(id:string)=>t.procs[0].say({type:'user',uuid:`r-${id}`,message:{role:'user',content:[{type:'tool_result',tool_use_id:id,content:'done'}]}})
    const cancels=()=>t.procs[0].requests.filter(request=>request.subtype==='cancel_async_message').map(request=>request.extra.message_uuid)
    /** The engine's own record of its queue, which holds more than messages. */
    const record=(operation:string)=>appendFileSync(join(t.dir,'x.jsonl'),`${JSON.stringify({type:'queue-operation',operation,content:'{"type":"queue-operation"'})}\n`)
    /** What the engine answers when Apex takes a message back. It announces it first. */
    const takesBack=(cancelled:boolean,meanwhile:()=>void=()=>{})=>{
      const proc=t.procs[0],request=proc.request.bind(proc)
      proc.request=async(subtype,extra)=>{
        const reply=await request(subtype,extra);if(subtype!=='cancel_async_message')return reply
        if(cancelled){record('dequeue');proc.say({type:'command_lifecycle',command_uuid:extra!.message_uuid,state:'cancelled'})}
        meanwhile();return {cancelled}
      }
    }
    const read=(id:string)=>{record('remove');t.procs[0].say({type:'command_lifecycle',command_uuid:id,state:'started'})}
    beforeEach(async()=>{
      vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});await byUser('Check the page')
      const proc=t.procs[0],send=proc.sendUser.bind(proc);writeFileSync(join(t.dir,'x.jsonl'),'')
      proc.sendUser=(...message)=>{const sent=send(...message);if(sent)record('enqueue');return sent}
      proc.autoEcho=false;init();takesBack(true)
    })
    afterEach(()=>{vi.useRealTimers()})
    const pass=(ms:number)=>vi.advanceTimersByTimeAsync(ms)

    it('lets the message in after two seconds, once, and shows it once',async()=>{
      call('wait');await byUser('Where are we?')
      await pass(1500);expect(t.procs[0].now).toEqual([])
      await pass(1500);expect(t.procs[0].now).toEqual(['Where are we?'])
      const [,seen,native]=t.procs[0].ids
      expect(cancels()).toEqual([seen]);expect(native).not.toBe(seen)
      t.procs[0].say({type:'user',uuid:native,message:{role:'user',content:'Where are we?'}})
      const shown=t.events.flatMap(e=>e.type==='session' && e.event.type==='items'?e.event.patches:[]).filter(p=>p.kind==='user' && p.text==='Where are we?')
      expect(new Set(shown.map(p=>p.id))).toEqual(new Set([seen]));expect(shown.at(-1)!.delivery).toBe('sent')
      await pass(5000);expect(t.procs[0].ids).toHaveLength(3)
      expect(t.procs[0].requests.some(request=>request.subtype==='interrupt')).toBe(false)
    })
    it('never does it while Claude writes, beside a command that could be lost, for a short call or an unanswered request',async()=>{
      await byUser('Where are we?')
      step('message_start');await pass(4000)
      call('build','Bash');also('wait2','mcp__x__y');await pass(4000);answered('build');answered('wait2')
      call('wait');also('edit','Edit');await pass(4000);answered('wait');answered('edit')
      call('short','WebFetch');await pass(1500);answered('short');await pass(4000)
      call('asks');t.procs[0].say({type:'control_request',request_id:'q',request:{subtype:'can_use_tool',tool_name:'AskUserQuestion',input:{}}});await pass(4000)
      expect(t.procs[0].now).toEqual([]);expect(cancels()).toEqual([])
      t.sm.respond('s1','q',{behavior:'allow'});await pass(1000)
      expect(t.procs[0].now).toEqual(['Where are we?'])
    })
    it('waits for the last call of a step: the engine could drop one still behind',async()=>{
      call('wait');also('next','WebSearch');await byUser('Where are we?');await pass(5000);expect(cancels()).toEqual([])
      answered('wait');await pass(1000);expect(t.procs[0].now).toEqual(['Where are we?'])
    })
    it('lets one message past at a time, the user first, and the others in order once it is read',async()=>{
      call('wait');await t.sm.send('s1','From another conversation');await byUser('Where are we?');await byUser('And the tests?')
      const [,other,first,second]=t.procs[0].ids
      await pass(3000)
      expect(cancels()).toEqual([second,first,other]);expect(t.procs[0].sent.slice(4)).toEqual(['Where are we?'])
      const own='22222222-2222-4222-8222-222222222222'
      await byUser('One more',own);await pass(3000);expect(t.procs[0].sent).toHaveLength(5) // Nothing else may reach the engine yet.
      read(t.procs[0].ids[4])
      expect(t.procs[0].sent.slice(5)).toEqual(['From another conversation','And the tests?','One more'])
      expect(t.procs[0].now).toEqual(['Where are we?']);expect(t.procs[0].ids.at(-1)).toBe(own)
      expect(new Set(t.procs[0].ids).size).toBe(8)
    })
    it('takes nothing back while the engine has anything else to read, such as a line of a Monitor',async()=>{
      call('wait');record('enqueue');await byUser('Where are we?');await pass(6000)
      expect(cancels()).toEqual([]);expect(t.procs[0].sent).toHaveLength(2)
      record('dequeue');await pass(1000);expect(t.procs[0].now).toEqual(['Where are we?'])
    })
    it('cuts nothing when a task ends at that very moment',async()=>{
      takesBack(true,()=>record('enqueue'));call('wait');await byUser('Where are we?');await pass(3000)
      expect(t.procs[0].sent).toEqual(['Check the page','Where are we?','Where are we?']);expect(t.procs[0].now).toEqual([])
      await pass(6000);expect(cancels()).toHaveLength(1)
    })
    it('sends again the one it took back when the turn ends at that very moment',async()=>{
      let ended=false
      takesBack(true,()=>{if(!ended){ended=true;answered('wait');t.procs[0].say({...ok,queued_turn_count:0})}})
      call('wait');await byUser('Where are we?');await byUser('And the tests?');await pass(4000)
      // The first one never left the engine's queue; the second, taken back, returns to it.
      expect(cancels()).toEqual([t.procs[0].ids[2]]);expect(t.procs[0].sent.slice(3)).toEqual(['And the tests?']);expect(t.procs[0].now).toEqual([])
      expect(t.sm.statusOf('s1')).toBe('running')
    })
    it('never sends again a message the engine has read meanwhile, nor on an engine that would cut the call',async()=>{
      takesBack(false);call('wait');await byUser('Where are we?');await pass(5000)
      expect(cancels()).toHaveLength(1);expect(t.procs[0].sent).toEqual(['Check the page','Where are we?'])
      init('2.1.286');await byUser('And now?');await pass(5000)
      expect(cancels()).toHaveLength(1);expect(t.procs[0].sent).toHaveLength(3)
    })
    it('puts the message back in the ordinary queue when the call ends at that very moment',async()=>{
      takesBack(true,()=>answered('wait'));call('wait');await byUser('Where are we?');await pass(3000)
      expect(t.procs[0].sent).toEqual(['Check the page','Where are we?','Where are we?']);expect(t.procs[0].now).toEqual([])
    })
    it('keeps the message visible as unconfirmed when the engine stops at that moment',async()=>{
      takesBack(true,()=>{t.procs[0].stopRequested=true});call('wait');await byUser('Where are we?');await pass(3000)
      expect(t.procs[0].sent).toHaveLength(2)
      const last=t.events.flatMap(e=>e.type==='session' && e.event.type==='items'?e.event.patches:[]).filter(p=>p.id===t.procs[0].ids[1]).at(-1)
      expect(last!.delivery).toBe('unconfirmed')
    })
  })

  it('shows no suggested reply while the work it handed over goes on',async()=>{
    await byUser('Build the site');handsWorkOver();started('fork',{is_backgrounded:true})
    t.procs[0].say({...ok,uuid:'r1',result:'I am building the site.'})
    const suggested=()=>t.events.flatMap(e=>e.type==='session' && e.event.type==='suggestion' && e.event.text?[e.event.text]:[])
    t.procs[0].say({type:'prompt_suggestion',suggestion:'Show me'});expect(suggested()).toEqual([])
    t.procs[0].say({...ok,uuid:'r2',result:'The site is ready.'});t.procs[0].say({type:'prompt_suggestion',suggestion:'Show me'})
    expect(suggested()).toEqual(['Show me'])
  })

  it('keeps the message and the turn when the engine refuses to move the command',async()=>{
    await byUser('Build the site')
    const proc=t.procs[0],request=proc.request.bind(proc)
    proc.request=async(subtype,extra)=>{if(subtype==='background_tasks')throw Error('Unknown request');return request(subtype,extra)}
    started('build');await byUser('Where are we?');await tick(5)
    expect(t.sm.statusOf('s1')).toBe('running')
    expect(proc.sent).toHaveLength(2)
  })

  it('answers at once while only background work runs: not queued, and the conversation is responding',async()=>{
    await byUser('Build the site');started('fork',{is_backgrounded:true});t.procs[0].say(ok)
    expect(t.sm.statusOf('s1')).toBe('idle')
    t.procs[0].autoEcho=false
    await byUser('Where are we?')
    expect(t.sm.statusOf('s1')).toBe('running')
    const shown=t.events.flatMap(e=>e.type==='session' && e.event.type==='items'?e.event.patches:[]).filter(p=>p.kind==='user').pop()
    expect(shown).toMatchObject({text:'Where are we?'});expect(shown!.delivery).toBeUndefined()
  })

  it('applies a new effort to the running engine instead of refusing the message, and still refuses when it cannot',async()=>{
    await byUser('Build the site');started('fork',{is_backgrounded:true});t.procs[0].say(ok)
    await t.sm.update('s1',{effort:'max'})
    await byUser('Where are we?')
    expect(t.procs).toHaveLength(1)
    expect(t.procs[0].requests).toContainEqual({subtype:'apply_flag_settings',extra:{settings:{effortLevel:'max'}}})
    expect(t.procs[0].sent).toEqual(['Build the site','Where are we?'])
    const proc=t.procs[0],request=proc.request.bind(proc)
    proc.request=async(subtype,extra)=>{if(subtype==='apply_flag_settings')throw Error('Unknown request');return request(subtype,extra)}
    await t.sm.update('s1',{effort:'low'})
    await expect(byUser('And now?')).rejects.toThrow('Le nouvel effort sera utilisé après la réponse en cours')
    expect(proc.sent).toHaveLength(2)
  })

  it('goes back to rest after answering a request a fork made while the main thread was at rest',async()=>{
    await byUser('Build the site');started('fork',{is_backgrounded:true});t.procs[0].say(ok)
    const ask=(id:string)=>t.procs[0].say({type:'control_request',request_id:id,request:{subtype:'can_use_tool',tool_name:'AskUserQuestion',input:{}}})
    ask('q1');expect(t.sm.statusOf('s1')).toBe('waiting')
    t.sm.respond('s1','q1',{behavior:'allow'});expect(t.sm.statusOf('s1')).toBe('idle')
    ask('q2');t.procs[0].say({type:'control_cancel_request',request_id:'q2'});expect(t.sm.statusOf('s1')).toBe('idle')
    // The main thread wakes up while the request waits: it is still working once the request is answered.
    ask('q3');t.procs[0].say({type:'stream_event',event:{type:'message_start',message:{id:'m1'}}})
    t.sm.respond('s1','q3',{behavior:'allow'});expect(t.sm.statusOf('s1')).toBe('running')
  })

  it('does not announce « it is under way » as the end of the work',async()=>{
    t.setNotify(true)
    const ends=()=>t.events.flatMap(e=>e.type==='session' && e.event.type==='turn-done'?[e.event.underWay===true]:[])
    await byUser('Build the site')
    handsWorkOver();started('fork',{is_backgrounded:true});t.procs[0].say({...ok,uuid:'r1',result:'I am building the site.'})
    expect(t.notes.map(note=>note.kind)).toEqual(['progress'])
    // A question answered meanwhile is a real answer.
    await byUser('Which colour?');t.procs[0].say({...ok,uuid:'r2',result:'Blue.'})
    // A correction passed on to the same worker is not.
    await byUser('Make it red');handsWorkOver({to:'fork',message:'Make it red'},'SendMessage');t.procs[0].say({...ok,uuid:'r3',result:'Changing it to red.'})
    t.procs[0].say({type:'system',subtype:'task_notification',task_id:'fork',status:'completed'})
    t.procs[0].say({...ok,uuid:'r4',result:'The site is ready.'})
    expect(t.notes.map(note=>note.kind)).toEqual(['progress','result','progress','result'])
    expect(ends()).toEqual([true,false,true,false])
  })

  it('still notifies a decision asked while work starts, and an ordinary subagent changes nothing',async()=>{
    t.setNotify(true)
    await byUser('Build the site');handsWorkOver();started('fork',{is_backgrounded:true})
    t.procs[0].say({...ok,uuid:'r1',result:'[ATTENTION] Which domain should it use?'})
    await byUser('Look for it');handsWorkOver({subagent_type:'Explore',prompt:'Look'});t.procs[0].say({...ok,uuid:'r2',result:'Looking.'})
    expect(t.notes.map(note=>note.kind)).toEqual(['result','result'])
  })

  it('tells Claude to stay available by default, never in a grouped conversation, with the choice off or on an API account',async()=>{
    const {AVAILABILITY_INSTRUCTIONS}=await import('../src/shared/availability')
    const told=()=>t.procs.at(-1)!.spec.commonInstructions!.includes(AVAILABILITY_INSTRUCTIONS)
    expect(t.store.state.prefs.stayAvailable).toBeUndefined() // Never chosen: on.
    await byUser('Hello');t.procs[0].say(ok);expect(told()).toBe(true)
    t.store.patchPrefs({stayAvailable:false});t.sm.stopIdleProcesses();await tick()
    await byUser('Hello');t.procs[1].say(ok);expect(told()).toBe(false)
    t.store.patchPrefs({stayAvailable:true});t.sm.stopIdleProcesses();await tick()
    await byUser('Hello');t.procs[2].say(ok);expect(told()).toBe(true)
    t.store.patchSession('s1',{coordinatorId:'organizer'});t.sm.stopIdleProcesses();await tick()
    await byUser('Hello');t.procs[3].say(ok);expect(told()).toBe(false)
    // Grouped, but an organizer too: the user talks to it.
    t.store.patchSession('worker',{coordinatorId:'s1'});t.sm.stopIdleProcesses();await tick()
    await byUser('Hello');t.procs[4].say(ok);expect(told()).toBe(true)
    t.store.patchSession('worker',{archived:true});t.sm.stopIdleProcesses();await tick()
    await byUser('Hello');expect(told()).toBe(false)
  })

  it('hands over the work asked by another conversation or a routine as well, but never an Agent Chat turn',async()=>{
    const {AVAILABILITY_INSTRUCTIONS:text,ORCHESTRATOR_AVAILABILITY_INSTRUCTIONS:orch,ANTIGRAVITY_AVAILABILITY_INSTRUCTIONS:ag,ANTIGRAVITY_ORCHESTRATOR_AVAILABILITY_INSTRUCTIONS:agOrch,availabilityInstructions,availabilityMode}=await import('../src/shared/availability')
    const [rule,exception]=['- A prompt the user did not type','- Work here yourself'].map(start=>text.split('\n').find(line=>line.startsWith(start))!)
    expect(rule).toContain('a scheduled routine, a message from another conversation');expect(rule).toContain('hand real work to a worker')
    expect(rule).toContain('ROUTINE OK, comes with the full result only')
    expect(exception).toContain('Agent Chat');expect(exception).not.toMatch(/routine|another conversation/)
    expect(orch).toContain('persistent background fork');expect(orch).toContain('wait_seconds')
    expect(ag).toContain('invoke_subagent');expect(agOrch).toContain('persistent background subagent')
    expect(availabilityMode('o',{sessions:{o:{},w:{coordinatorId:'o'}}})).toBe('orchestrator')
    expect(availabilityMode('p',{sessions:{p:{pullRequests:['https://github.com/org/repo/pull/1']}}})).toBe('orchestrator')
    expect(availabilityMode('w',{sessions:{o:{},w:{coordinatorId:'o'}}})).toBe('none')
    expect(availabilityInstructions('antigravity','orchestrator')).toContain(agOrch)
  })

  it('upgrades a Claude conversation into orchestrator mode automatically when it gains a grouped worker',async()=>{
    const {ORCHESTRATOR_AVAILABILITY_INSTRUCTIONS}=await import('../src/shared/availability')
    await byUser('Hello');t.procs[0].say(ok)
    expect(t.procs[0].spec.commonInstructions).not.toContain(ORCHESTRATOR_AVAILABILITY_INSTRUCTIONS)
    // Once a worker is grouped under s1, syncAvailability stops the idle process and the next send upgrades automatically.
    t.store.patchSession('worker-1',{coordinatorId:'s1'})
    t.sm.syncAvailability('s1');await tick()
    await byUser('Status?')
    expect(t.procs).toHaveLength(2)
    expect(t.procs[1].spec.commonInstructions).toContain(ORCHESTRATOR_AVAILABILITY_INSTRUCTIONS)
    t.procs[1].say(ok)
    // Even without syncAvailability, ensureProcess upgrades on the next idle send when mode changes.
    t.store.patchSession('worker-1',{archived:true})
    await byUser('Alone again')
    expect(t.procs).toHaveLength(3)
    expect(t.procs[2].spec.commonInstructions).not.toContain(ORCHESTRATOR_AVAILABILITY_INSTRUCTIONS)
    t.procs[2].say(ok)
  })

  it('reads usage only from running engines announcing detached reads, preferring an idle one',async()=>{
    await byUser('Hello')
    // Before init capability is announced, engine is not eligible.
    expect(t.sm.canReadUsage('a')).toBe(false)
    expect(t.sm.runningUsage('a')).toBeUndefined()
    // Engine announces detached usage capability.
    t.procs[0].say({type:'system',subtype:'init',claude_code_version:'2.1.355',capabilities:['get_usage_detached_v1']})
    expect(t.sm.canReadUsage('a')).toBe(true)
    const reply=await t.sm.runningUsage('a')
    expect(reply).toBeDefined()
    expect(t.procs[0].requests.some(r=>r.subtype==='get_usage' && r.extra.detached===true && r.extra.skip_behaviors===true)).toBe(true)
    t.procs[0].say(ok)
    // Identity change invalidates the running engine as a usage reader for that account.
    t.store.patchAccount('a',{email:'other@example.com'})
    expect(t.sm.canReadUsage('a')).toBe(false)
    expect(t.sm.runningUsage('a')).toBeUndefined()
  })

  it('does not create permanent runtimes when opening idle conversations to read',async()=>{
    const file=join(t.dir,'read-only.jsonl')
    writeFileSync(file,[
      JSON.stringify({type:'user',uuid:'u-1',message:{role:'user',content:'Hello from disk'}}),
      JSON.stringify({type:'assistant',message:{id:'m-1',role:'assistant',content:[{type:'text',text:'Answer on disk'}]}})
    ].join('\n')+'\n')
    t.catalog.transcriptPath=(id?:string)=>id==='cold-missing'?undefined:file
    // Cold state: missing transcript creates no runtime.
    const empty=await t.sm.snapshot('cold-missing')
    expect(empty.items).toEqual([])
    expect(t.sm.liveIds()).toEqual([])
    // Reading 20 idle conversations with transcripts creates zero runtimes.
    for(let i=0;i<20;i++){
      const id=`idle-read-${i}`
      t.store.patchSession(id,{accountId:'a',cwd:t.dir})
      const snap=await t.sm.snapshot(id)
      expect(snap.items.map(item=>item.kind)).toEqual(['user','text'])
    }
    expect(t.sm.liveIds()).toEqual([])
  })

  it('evicts finished idle runtimes beyond the cap only when safe, and preserves reopen and send after eviction',async()=>{
    const paths=new Map<string,string>()
    t.catalog.transcriptPath=(id?:string)=>id?paths.get(id):undefined
    const writeTranscript=(id:string,userId:string,userText:string,assistantId:string,assistantText:string)=>{
      const file=join(t.dir,`${id}.jsonl`)
      paths.set(id,file)
      writeFileSync(file,[
        JSON.stringify({type:'user',uuid:userId,message:{role:'user',content:userText}}),
        JSON.stringify({type:'assistant',message:{id:assistantId,role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:assistantText}]}})
      ].join('\n')+'\n')
    }
    const finishConv=async(id:string,text:string,reply:string,persistToDisk=true)=>{
      t.store.patchSession(id,{accountId:'a',cwd:t.dir,permissionMode:'bypassPermissions'})
      await t.sm.send(id,text)
      const proc=t.procs.at(-1)!
      const userId=proc.ids.at(-1)!
      const assistantId=`asst-${id}`
      proc.say({type:'assistant',message:{id:assistantId,role:'assistant',content:[{type:'text',text:reply}]}})
      proc.say(ok)
      if(persistToDisk){
        writeTranscript(id,userId,text,assistantId,reply)
        await t.sm.reconcilePendingReceipts()
      }
      await proc.stop()
      return {userId,assistantId}
    }

    // Protected runtimes (all older than the finished batch): none of these may be evicted.
    // 1. Running
    t.store.patchSession('keep-running',{accountId:'a',cwd:t.dir,permissionMode:'bypassPermissions'})
    await t.sm.send('keep-running','Still going')
    const runtimes=(t.sm as any).runtimes as Map<string,any>
    runtimes.get('keep-running').lastActivity=1

    // 2. Pending permission
    await finishConv('keep-pending','Ask','Pending')
    runtimes.get('keep-pending').pending.set('req-1',{requestId:'req-1',toolName:'Bash',input:{}})
    runtimes.get('keep-pending').lastActivity=2

    // 3. Unconfirmed outgoing message
    await finishConv('keep-unconfirmed','Send','Done',false)
    runtimes.get('keep-unconfirmed').lastActivity=3

    // 4. Background task
    await finishConv('keep-bg','Bg','Done')
    runtimes.get('keep-bg').backgroundTasks=1
    runtimes.get('keep-bg').lastActivity=4

    // 5. Limited
    await finishConv('keep-limit','Lim','Done')
    runtimes.get('keep-limit').limit={accountId:'a',message:'limit'}
    runtimes.get('keep-limit').lastActivity=5

    // 6. Drafted
    await finishConv('keep-draft','Dr','Done')
    runtimes.get('keep-draft').draft='partial text'
    runtimes.get('keep-draft').lastActivity=6

    // 7. Assistant item not yet in the transcript on disk
    const unFlushed=await finishConv('keep-unflushed','Sync','Not on disk yet',true)
    writeFileSync(paths.get('keep-unflushed')!,JSON.stringify({type:'user',uuid:unFlushed.userId,message:{role:'user',content:'Sync'}})+'\n')
    runtimes.get('keep-unflushed').lastActivity=7

    // 16 clean finished idle runtimes: oldest 4 (fin-0..fin-3) should be evicted, newest 12 kept.
    for(let i=0;i<16;i++){
      const id=`fin-${i}`
      await finishConv(id,`Prompt ${i}`,`Reply ${i}`,true)
      runtimes.get(id).lastActivity=100+i
    }
    const beforeEvict=await t.sm.snapshot('fin-0')
    // Drive enough ticks for bounded reads per tick (4/tick) to evict all 5 excess finished runtimes.
    for(let tickNum=0;tickNum<3;tickNum++)await (t.sm as any).evictIdleRuntimes()
    expect(t.sm.liveIds()).not.toContain('fin-0')

    for(let i=0;i<5;i++)expect(t.sm.liveIds()).not.toContain(`fin-${i}`)
    for(let i=5;i<16;i++)expect(t.sm.liveIds()).toContain(`fin-${i}`)
    for(const keep of ['keep-running','keep-pending','keep-unconfirmed','keep-bg','keep-limit','keep-draft','keep-unflushed']){
      expect(t.sm.liveIds(),`should keep ${keep}`).toContain(keep)
    }

    // Opening fin-0 again after eviction returns the same items and creates no permanent runtime.
    const afterEvict=await t.sm.snapshot('fin-0')
    expect(afterEvict.items).toEqual(beforeEvict.items)
    expect(t.sm.liveIds()).not.toContain('fin-0')

    // Sending to fin-0 after eviction starts a fresh process and completes cleanly.
    const procsBefore=t.procs.length
    await t.sm.send('fin-0','Follow up after eviction')
    expect(t.procs.length).toBe(procsBefore+1)
    expect(t.procs.at(-1)!.sent).toContain('Follow up after eviction')
    t.procs.at(-1)!.say(ok)

    // A send already on its way uses its runtime, even while nothing else says so: a dropped one could no longer be stopped.
    for(let i=0;i<4;i++)await finishConv(`late-${i}`,`Late ${i}`,`Reply ${i}`)
    runtimes.get('fin-5').lastActivity=1
    let found!:(holders:Map<string,{pid:number}>)=>void
    t.holders.mockImplementationOnce(()=>new Promise(resolve=>{found=resolve}))
    const sending=t.sm.send('fin-5','Sent during the cleanup')
    await new Promise(resolve=>setImmediate(resolve))
    for(let tickNum=0;tickNum<3;tickNum++)await (t.sm as any).evictIdleRuntimes()
    found(new Map());await sending
    const proc=t.procs.at(-1)!
    expect(proc.sent).toContain('Sent during the cleanup')
    expect(t.sm.ownPids().has(proc.pid)).toBe(true);expect(t.sm.busyIds()).toContain('fin-5')
    proc.say(ok);await proc.stop()
  })

  it('keeps a conversation whose saved transcript does not say that its last message is the answer',async()=>{
    const paths=new Map<string,string>()
    t.catalog.transcriptPath=(id?:string)=>id?paths.get(id):undefined
    const runtimes=(t.sm as any).runtimes as Map<string,any>
    for(let i=0;i<14;i++){
      const id=`end-${i}`,saved=i===0?null:'end_turn'
      t.store.patchSession(id,{accountId:'a',cwd:t.dir,permissionMode:'bypassPermissions'})
      await t.sm.send(id,`Prompt ${i}`)
      const proc=t.procs.at(-1)!,message={id:`asst-${id}`,role:'assistant',stop_reason:saved,content:[{type:'text',text:`Reply ${i}`}]}
      proc.say({type:'assistant',message});proc.say(ok)
      const file=join(t.dir,`${id}.jsonl`)
      writeFileSync(file,[{type:'user',uuid:proc.ids.at(-1)!,message:{role:'user',content:`Prompt ${i}`}},{type:'assistant',message}].map(line=>JSON.stringify(line)).join('\n')+'\n')
      paths.set(id,file)
      await proc.stop();await t.sm.reconcilePendingReceipts()
      runtimes.get(id).lastActivity=100+i
    }
    const answer=async()=>(await t.sm.snapshot('end-0')).items.findLast(item=>item.kind==='text' && item.phase==='final')
    expect(await answer()).toMatchObject({text:'Reply 0'})
    for(let tickNum=0;tickNum<3;tickNum++)await (t.sm as any).evictIdleRuntimes()
    expect(t.sm.liveIds()).not.toContain('end-1')
    expect(await answer()).toMatchObject({text:'Reply 0'})
  })

  it('remembers eviction refusal for live-only items and caps transcript reads per tick across ten ticks',async()=>{
    const transcripts=await import('../src/main/transcripts')
    const paths=new Map<string,string>()
    t.catalog.transcriptPath=(id?:string)=>id?paths.get(id):undefined
    const runtimes=(t.sm as any).runtimes as Map<string,any>
    const finishMissing=async(id:string,lastActivity:number)=>{
      t.store.patchSession(id,{accountId:'a',cwd:t.dir,permissionMode:'bypassPermissions'})
      await t.sm.send(id,`Prompt ${id}`)
      const proc=t.procs.at(-1)!,userId=proc.ids.at(-1)!,file=join(t.dir,`${id}.jsonl`)
      proc.say({type:'assistant',message:{id:`asst-${id}`,role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:`Reply ${id}`}]}})
      proc.say(ok)
      writeFileSync(file,JSON.stringify({type:'user',uuid:userId,message:{role:'user',content:`Prompt ${id}`}})+'\n')
      paths.set(id,file)
      await proc.stop()
      await t.sm.reconcilePendingReceipts()
      runtimes.get(id).lastActivity=lastActivity
      return {userId,file}
    }
    // 13 finished runtimes (> cap 12), each missing its assistant reply on disk so all 13 stay candidates across every tick.
    const files:string[]=[]
    for(let i=0;i<13;i++){
      const {file}=await finishMissing(`missing-${i}`,100+i)
      files.push(file)
    }

    const readSpy=vi.spyOn(transcripts,'readConversation')
    try{
      // Tick 1: capped at 4 transcript reads (not all 13).
      await (t.sm as any).evictIdleRuntimes()
      expect(readSpy.mock.calls.length).toBe(4)

      // Ticks 2..10: remaining 9 are read once each (max 4/tick), and refused runtimes are never re-read.
      for(let i=1;i<10;i++)await (t.sm as any).evictIdleRuntimes()
      expect(readSpy.mock.calls.length).toBe(13)
      for(const file of files)expect(readSpy.mock.calls.filter(([p])=>p===file).length).toBe(1)
      expect(t.sm.liveIds()).toContain('missing-0')

      // Once missing-0's reply lands on disk (file size/mtime changes), a new tick re-checks only missing-0 and evicts it.
      appendFileSync(files[0],JSON.stringify({type:'assistant',message:{id:'asst-missing-0',role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:'Reply missing-0'}]}})+'\n')
      await (t.sm as any).evictIdleRuntimes()
      expect(readSpy.mock.calls.filter(([p])=>p===files[0]).length).toBe(2)
      expect(readSpy.mock.calls.length).toBe(14)
      expect(t.sm.liveIds()).not.toContain('missing-0')
    }finally{readSpy.mockRestore()}
  })
})

describe('DraftThrottle',()=>{
  it('sends at most one draft per interval and conversation, always the latest, and flushes only a pending one',async()=>{
    const {DraftThrottle}=await import('../src/main/draftThrottle')
    vi.useFakeTimers()
    try{
      const sent:string[]=[],drafts=new DraftThrottle((id,draft)=>sent.push(`${id}:${draft.text}`))
      drafts.flush('a');expect(sent).toEqual([])
      for(const text of ['1','12','123'])drafts.schedule('a',{type:'draft',text,thinking:false})
      drafts.schedule('b',{type:'draft',text:'b',thinking:false})
      vi.advanceTimersByTime(59);expect(sent).toEqual([])
      vi.advanceTimersByTime(1);expect(sent).toEqual(['a:123','b:b'])
      drafts.schedule('a',{type:'draft',text:'1234',thinking:false});drafts.flush('a');drafts.flush('a')
      vi.advanceTimersByTime(100);expect(sent).toEqual(['a:123','b:b','a:1234'])
      drafts.schedule('a',{type:'draft',text:'stale',thinking:false});drafts.now('a',{type:'draft',text:null,thinking:false})
      vi.advanceTimersByTime(100);expect(sent.slice(3)).toEqual(['a:null']);expect(drafts.has('a')).toBe(false)
    }finally{vi.useRealTimers()}
  })
})
