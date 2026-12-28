import {mkdtempSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {Store} from '../src/main/store'
import {Engines} from '../src/main/engines'
import {Orchestration} from '../src/main/orchestration'
import {LimitManager,savedLimitPauses} from '../src/main/limitManager'
import {ConversationMailbox,HeldMail} from '../src/main/conversationMailbox'
import {ConversationJournal} from '../src/main/journal'
import {InterruptedWork} from '../src/main/recovery'
import {QuotaResumes} from '../src/main/quotaResumes'
import {GitHubBridge} from '../src/main/githubBridge'
import {importedHandoff} from '../src/main/claudeImport'
import {handoffContext} from '../src/shared/handoff'
import {launchPrompt} from '../src/shared/launchRelaunch'
import {routinePrompt,type LocalRoutine,type RoutineRun} from '../src/shared/localRoutines'
import {promptWithProjectContext,visibleProjectPrompt} from '../src/shared/projects'
import {RESUME_INTERRUPTED_PROMPT} from '../src/shared/recovery'
import {parseUserMessage} from '../src/shared/userMessage'
import type {Account,RelaisEvent,SessionSummary} from '../src/shared/types'

describe('cross-conversation engine boundary',()=>{
  it('creates an override for an existing native conversation, retains unread state, and passes the guard to the engine',async()=>{
    const store=new Store(mkdtempSync(join(tmpdir(),'apex-message-engine-')))
    store.state.accounts=[{id:'a',kind:'cli',configDir:null,label:'A',letter:'A',color:'#000',loggedIn:true}]
    const summary=(id:string):SessionSummary=>({id,title:id,cwd:store.dir,accountId:'a',model:'opus',effort:'high',permissionMode:'default',pinned:false,archived:false,status:'idle',source:'cli',hasTranscript:true,heldElsewhere:false,lastActivityAt:10})
    const source=summary('source'),target=summary('native-target')
    store.patchSession('source',{})
    const engine={send:vi.fn(async(id:string,text:string,_images:unknown,_automatic:boolean,_files:unknown,valid:()=>boolean)=>{
      expect(id).toBe('native-target');expect(valid()).toBe(true)
      store.stageOutgoingMessage(id,{id:'out',kind:'user',text,timestamp:Date.now()})
    }),hasPendingRequests:()=>false}
    const catalog={summary:(id:string)=>id===source.id?source:id===target.id?target:undefined,summaries:()=>[source,target]}
    const engines=new Engines({store,accounts:{get:(id:string)=>store.account(id)} as any,claude:engine as any,codex:{summaries:()=>[],owns:()=>false} as any,catalog:catalog as any,journal:{} as any,changed:()=>{},emit:()=>{}})
    const service=new Orchestration({store,summaries:()=>engines.summaries(),snapshot:async()=>{throw Error('not used')},place:()=>{},start:async()=>'',send:(id,text,valid)=>engines.send(id,text,[],[],valid,true),hasPending:id=>engines.hasPendingRequests(id),changed:()=>{}})
    expect(store.state.sessions['native-target']).toBeUndefined()
    const result=await service.sendMessage('source',{request_id:'message-123',target_id:'native-target',message:'Run the tests.'})
    expect(result.delivery).toBe('submitted')
    expect(engine.send).toHaveBeenCalledTimes(1)
    expect(store.state.sessions['native-target'].outgoingMessages?.[0].text).toContain('Run the tests.')
    expect(store.state.sessions['native-target'].unread).toBeUndefined()
    store.flush()
  })
})

describe('engine summaries memo',()=>{
  it('starts cold, computes once per change or synchronous run, and keeps an unchanged summary’s object',async()=>{
    const store=new Store(mkdtempSync(join(tmpdir(),'apex-summaries-memo-')))
    const entries=new Map<string,SessionSummary>()
    const summary=(id:string,patch:Partial<SessionSummary>={}):SessionSummary=>({id,title:id,cwd:store.dir,accountId:'a',pinned:false,archived:false,status:'idle',source:'cli',hasTranscript:true,heldElsewhere:false,lastActivityAt:10,...patch})
    // The catalog builds fresh objects on every call, like the real one.
    const catalog={summary:(id:string)=>entries.get(id),summaries:vi.fn(()=>[...entries.values()].map(item=>({...item})))}
    const engines=new Engines({store,accounts:{get:()=>undefined} as any,claude:{} as any,codex:{summaries:()=>[],owns:()=>false} as any,catalog:catalog as any,journal:{} as any,changed:()=>{},emit:()=>{},memoizeSummaries:true})
    // Cold: nothing listed, nothing found.
    expect(engines.summaries()).toEqual([])
    expect(engines.listed('one')).toBeUndefined()
    await Promise.resolve()
    entries.set('one',summary('one',{lastActivityAt:20}));entries.set('two',summary('two'))
    catalog.summaries.mockClear()
    const first=engines.summaries()
    first.pop()
    // Same synchronous run: one computation, and each caller gets its own array.
    expect(engines.summaries().map(item=>item.id)).toEqual(['one','two'])
    const one=engines.listed('one'),two=engines.listed('two')
    expect(one).toBe(first[0])
    expect(catalog.summaries).toHaveBeenCalledTimes(1)
    // A store write is a change: recomputed, the unchanged summaries keep their objects.
    store.patchSession('one',{title:'Renamed record'})
    expect(engines.listed('one')).toBe(one)
    expect(catalog.summaries).toHaveBeenCalledTimes(2)
    // An explicit invalidation (any app event) is a change too; a changed summary is a new object.
    entries.set('two',summary('two',{status:'running'}))
    engines.invalidateSummaries()
    expect(engines.listed('two')).not.toBe(two)
    expect(engines.listed('two')?.status).toBe('running')
    expect(engines.listed('one')).toBe(one)
    expect(catalog.summaries).toHaveBeenCalledTimes(3)
    // A change without any signal is read at the next synchronous run.
    entries.delete('one')
    await Promise.resolve()
    expect(engines.listed('one')).toBeUndefined()
    expect(engines.summaries().map(item=>item.id)).toEqual(['two'])
    expect(catalog.summaries).toHaveBeenCalledTimes(4)
    store.flush()
  })
})

/** The real router, quota manager, messages between conversations and held mail, over a Google engine that only records what reaches it. */
function quotaFixture(dir=mkdtempSync(join(tmpdir(),'apex-quota-send-'))) {
  const store=new Store(dir),sent:[string,string][]=[],running=new Set<string>(),waiting=new Set<string>(),events:RelaisEvent[]=[]
  const reset=Math.ceil(Date.now()/1000)+3600
  // Read just after the pause it may end: an older reading never ends one.
  const usage=(utilization:number)=>({status:'allowed' as const,updatedAt:Date.now()+(utilization<.9?1:0),fiveHour:{utilization,resetsAt:reset}})
  const account:Account={id:'a',provider:'antigravity',label:'Google',letter:'G',color:'#000',kind:'profile',configDir:null,loggedIn:true,models:[{value:'gemini',label:'Gemini'}],usage:usage(.92)}
  store.state.accounts=[account]
  store.state.prefs.autoSwitch=true
  for(const id of ['source','target'])store.patchSession(id,{title:id,cwd:dir,model:'gemini',accountId:'a',provider:'antigravity',accountRouting:'auto',lastActivityAt:1,createdInRelais:true})
  const refuse:{error?:Error}={},provider={refresh:async()=>{}}
  // Google prepares one prompt at a time. `slow.text` is the one being prepared until `slow.ready`; a Stop drops them all.
  const slow:{text?:string;ready:Promise<void>;finish:()=>void}={ready:Promise.resolve(),finish:()=>{}}
  // The engine finds the quota closed again for the next `count` prompts.
  const parks={count:0}
  let stops=0,tail:Promise<unknown>=Promise.resolve()
  const google={busyIds:()=>[...running],workingIds:()=>[...running],summaries:()=>[],hasPendingRequests:(id:string)=>waiting.has(id),
    summary:(id:string)=>store.state.sessions[id]?{id,title:id,pinned:false,archived:false,source:'relais',hasTranscript:true,heldElsewhere:false,...store.session(id),status:running.has(id)?'running':waiting.has(id)?'waiting':'idle'}:undefined,
    interrupt:async()=>{stops++},
    send:(...args:[string,string,unknown,unknown,(()=>boolean)?])=>{const task=tail.then(()=>google.leave(stops,...args));tail=task.catch(()=>{});return task},
    leave:async(before:number,id:string,text:string,_images:unknown,_files:unknown,valid?:()=>boolean)=>{
      if(slow.text===text)await slow.ready
      if(stops!==before)throw Error('Envoi Antigravity annulé.')
      if(refuse.error)throw refuse.error
      if(valid && !valid())throw Error('Envoi Antigravity annulé.')
      if(parks.count){parks.count--;limits.pause({id,provider:'antigravity',accountId:'a',model:'gemini',reason:'reserve',pendingPrompt:text,dueAt:null,parking:'held'});return 'parked'}
      sent.push([id,text]);running.add(id);store.patchSession(id,{lastActivityAt:Date.now()})
    }}
  const engines:Engines=new Engines({store,accounts:{get:(id:string)=>store.account(id),list:()=>store.state.accounts} as any,antigravity:google as any,claude:{workingIds:()=>[],busyIds:()=>[]} as any,
    codex:{owns:()=>false,workingIds:()=>[],busyIds:()=>[],summaries:()=>[]} as any,catalog:{summary:()=>undefined,summaries:()=>[]} as any,journal:{append:()=>{},has:()=>false} as any,changed:()=>{},emit:event=>events.push(event),
    limitInfo:id=>limits.limitInfo(id),onReservePause:input=>{limits.pause(input)},onCancelLimitPause:id=>{limits.cancel(id)},claimLimitPause:(id,parking)=>limits.claim(id,parking),releasingLimitPause:id=>limits.releasing(id),holdsForQuota:id=>limits.holds(id)})
  const limits:LimitManager=new LimitManager({store,summary:id=>engines.summary(id),pending:id=>waiting.has(id),refresh:()=>provider.refresh(),switchAccount:async()=>{},
    resumeSend:(id,text,valid,parking)=>engines.send(id,text,[],[],valid,true,false,undefined,parking),emit:event=>events.push(event),changed:()=>{}})
  limits.start()
  const automatic=(id:string,text:string,valid:()=>boolean=()=>true)=>engines.send(id,text,[],[],valid,true)
  const mailbox=new ConversationMailbox(new ConversationJournal(join(dir,'correspondence')))
  const held=new HeldMail({store,mailbox,summary:id=>engines.summary(id),ready:id=>!waiting.has(id) && !engines.quotaHeld(id),send:automatic,failed:()=>{}})
  const messages=new Orchestration({store,summaries:()=>Object.keys(store.state.sessions).flatMap(id=>engines.summary(id) ?? []),snapshot:async()=>{throw Error('not used')},place:()=>{},start:async()=>'',send:automatic,quotaHeld:id=>engines.quotaHeld(id),
    deliverHeld:(id,key,source,text)=>{mailbox.deliver(id,key,source,text);held.record(id,key)},relayState:(id,key)=>mailbox.records(id).find(item=>item.id===key)?.relayState,hasPending:id=>waiting.has(id),changed:()=>{}})
  const settle=async()=>{for(let n=0;n<5;n++)await new Promise(resolve=>setImmediate(resolve))}
  return {store,sent,running,waiting,events,engines,limits,mailbox,held,messages,automatic,refuse,parks,provider,settle,
    /** Leaves this prompt in preparation until the returned function is called. */
    hold:(text:string)=>{slow.text=text;slow.ready=new Promise(resolve=>{slow.finish=resolve});return ()=>slow.finish()},
    /** Share of the window used once it has reset. */
    after:.05,
    /** The quota window reopened, seen or not yet by the quota manager. */
    reopen:()=>{store.patchAccount('a',{usage:usage(.05)})},
    wake:async()=>{store.patchAccount('a',{usage:usage(.05)});limits.onAccountsUpdated();await settle()},
    done:(id:string)=>running.delete(id),
    message:(n:number,text='Task '+n)=>messages.sendMessage('source',{request_id:'message-'+n,target_id:'target',message:text}),
    stop:()=>{limits.dispose();store.flush()}}
}

describe('prompts that can only wait for quota',()=>{
  it('keeps every prompt the user types while waiting, in order, across a restart, and sends them once',async()=>{
    const t=quotaFixture()
    expect(t.limits.hasPaused()).toBe(false)
    await Promise.all([t.engines.send('target','First',[]),t.engines.send('target','Second',[])])
    await t.engines.send('target','x'.repeat(70_000),[])
    expect(t.sent).toEqual([])
    const text='First\n\nSecond\n\n'+'x'.repeat(70_000)
    expect(new Store(t.store.dir).state.limitPauses?.target.pendingPrompt).toBe(text)
    await t.wake()
    expect(t.sent).toEqual([['target',text]])
    expect(t.limits.hasPaused()).toBe(false)
    t.stop()
  })
  it('sends the waiting prompt before a new one typed once the quota reopened, and keeps it if that fails',async()=>{
    const t=quotaFixture()
    await t.engines.send('target','First',[])
    t.reopen();t.refuse.error=Error('Engine refused')
    await expect(t.engines.send('target','Second',[])).rejects.toThrow('Engine refused')
    expect(t.limits.get('target')?.pendingPrompt).toBe('First')
    delete t.refuse.error
    await t.engines.send('target','Second',[])
    expect(t.sent).toEqual([['target','First'],['target','Second']])
    expect(t.limits.hasPaused()).toBe(false)
    await t.wake();expect(t.sent).toHaveLength(2)
    t.stop()
  })
  it.each(['a new prompt','the quota manager'])('lets nothing typed meanwhile pass in front of what waited, sent by %s',async by=>{
    const t=quotaFixture(),texts=()=>t.sent.map(([,text])=>text),newest=by==='a new prompt'?['Second']:[]
    const routine='[Apex routine: Daily]\nDue 28/12/2026, 09:00, sent 28/12/2026, 09:00.\n\nCheck the queue.'
    t.limits.pause({id:'target',provider:'antigravity',accountId:'a',model:'gemini',reason:'reserve',pendingPrompt:routine,dueAt:Date.now()+3_600_000})
    await t.engines.send('target','First',[])
    const ready=t.hold(routine)
    t.reopen()
    const leaving=by==='a new prompt'?t.engines.send('target','Second',[],[],undefined,false,true):t.wake()
    await t.settle()
    const correction=t.engines.send('target','Correction',[],[],undefined,false,'phone')
    // An automatic prompt is refused as long as the user's own ones are on their way: its sender keeps it.
    await expect(t.automatic('target','Mail')).rejects.toThrow('Quota en réserve')
    await t.settle();ready();await Promise.all([leaving,correction]);await t.settle()
    expect(texts()).toEqual([routine,'First',...newest,'Correction']);expect(t.limits.hasPaused()).toBe(false);expect(t.limits.holds('target')).toBe(false)
    t.stop()
  })
  it.each(['a new prompt','the quota manager'])('never sends later what a Stop caught on its way, sent by %s',async by=>{
    const t=quotaFixture(),login='The login for example.com is saved in the vault ("Work"). Sign in and continue.'
    await t.engines.send('target','First',[])
    await t.engines.send('target',login,[],[],undefined,true,false,undefined,'typed')
    const ready=t.hold('First')
    t.reopen()
    const leaving=by==='a new prompt'?t.engines.send('target','Second',[]).catch((error:Error)=>error.message):t.wake()
    await t.settle()
    const typedBefore=t.engines.send('target','Typed before the stop',[]).catch((error:Error)=>error.message)
    await t.settle()
    await t.engines.interrupt('target')
    const typedAfter=t.engines.send('target','Typed after the stop',[])
    ready()
    if(by==='a new prompt')expect(await leaving).toMatch(/annulé/)
    expect(await typedBefore).toMatch(/annulé/);await typedAfter
    t.done('target');await t.wake();t.done('target');await t.wake()
    expect(t.sent.map(([,text])=>text)).toEqual(['Typed after the stop']);expect(t.limits.hasPaused()).toBe(false)
    expect(new Store(t.store.dir).state.limitPauses?.target).toBeUndefined()
    t.stop()
  })
  it.each(['a new prompt','the quota manager'])('keeps the order and sends nothing twice when the quota closes again on the way, sent by %s',async by=>{
    const t=quotaFixture(),login='The login for example.com is saved in the vault ("Work"). Sign in and continue.'
    await t.engines.send('target','First',[])
    await t.engines.send('target',login,[],[],undefined,true,false,undefined,'typed')
    t.reopen();t.parks.count=1
    if(by==='a new prompt')expect(await t.engines.send('target','Second',[])).toBe('parked')
    else await t.wake()
    const newest=by==='a new prompt'?['Second']:[]
    expect(t.sent).toEqual([])
    expect(t.store.state.limitPauses?.target.pendingParts).toEqual(['First',login,...newest])
    await t.wake()
    for(let n=0;n<4;n++){t.done('target');await t.settle()}
    expect(t.sent.map(([,text])=>text)).toEqual(['First',login,...newest]);expect(t.limits.hasPaused()).toBe(false)
    t.stop()
  })
  it('sends nothing more to a conversation archived while its first waiting message left',async()=>{
    const t=quotaFixture(),login='The login for example.com is saved in the vault ("Work"). Sign in and continue.'
    await t.engines.send('target','First',[])
    await t.engines.send('target',login,[],[],undefined,true,false,undefined,'typed')
    const push=t.sent.push.bind(t.sent)
    t.sent.push=(...sent)=>{t.store.patchSession('target',{archived:true});return push(...sent)}
    await t.wake()
    expect(t.sent.map(([,text])=>text)).toEqual(['First'])
    t.stop()
  })
  describe('when a message Apex wrote waits with one the user typed',()=>{
    const routine='[Apex routine: Daily]\nDue 28/12/2026, 09:00, sent 28/12/2026, 09:00.\n\nCheck the queue.'
    const login='The login for example.com is saved in the vault ("Work"). Sign in and continue.'
    /** The limit stopped the routine in its first seconds; the vault answered and the user wrote during the wait. */
    const mixed=async()=>{
      const t=quotaFixture()
      t.limits.pause({id:'target',provider:'antigravity',accountId:'a',model:'gemini',reason:'reserve',pendingPrompt:routine,dueAt:Date.now()+3_600_000})
      await t.engines.send('target','Fix the header.',[]);await t.engines.send('target','And the footer.',[])
      await t.engines.send('target',login,[],[],undefined,true,false,undefined,'typed')
      return t
    }
    const texts=(t:{sent:[string,string][]})=>t.sent.map(([,text])=>text)
    const all=[routine,'Fix the header.\n\nAnd the footer.',login]
    it('sends each on its own, in order, so the thread names what nobody typed and shows what the user did',async()=>{
      const t=await mixed()
      // One text for an earlier version, which would still send all of it.
      const saved=savedLimitPauses(JSON.parse(JSON.stringify(t.store.state.limitPauses))).target
      expect(saved.pendingPrompt).toBe(all.join('\n\n'));expect(saved.pendingParts).toEqual(all)
      expect(savedLimitPauses({target:{...saved,pendingPrompt:'Written by an earlier version'}}).target).not.toHaveProperty('pendingParts')
      await t.wake()
      expect(texts(t)).toEqual(all);expect(t.limits.hasPaused()).toBe(false)
      expect(texts(t).map(text=>parseUserMessage(text).kind)).toEqual(['routine','plain','resume'])
      t.done('target');await t.wake();expect(t.sent).toHaveLength(3)
      t.stop()
    })
    it('keeps only what has not left when one of them fails, whoever sends them',async()=>{
      for(const by of ['the quota manager','a new prompt','Use the reserve']) {
        const t=await mixed(),push=t.sent.push.bind(t.sent)
        t.sent.push=(...items)=>{if(items[0][1]===all[1] && !t.refuse.error){t.refuse.error=Error('Engine refused');throw t.refuse.error}return push(...items)}
        if(by==='the quota manager')await t.wake()
        else if(by==='a new prompt') {t.reopen();await expect(t.engines.send('target','Newest',[])).rejects.toThrow('Engine refused')}
        else {t.reopen();await expect(t.limits.override('target')).rejects.toThrow('Engine refused')}
        expect(texts(t),by).toEqual([routine])
        // Handed to the engine by the quota manager, the failed one is never sent blindly again; its author still has the other.
        const left=by==='a new prompt'?all.slice(1):all.slice(2)
        expect(t.limits.get('target')?.pendingPrompt,by).toBe(left.join('\n\n'))
        expect(new Store(t.store.dir).state.limitPauses?.target.pendingPrompt,by).toBe(left.join('\n\n'))
        t.refuse.error=undefined;t.sent.push=push;t.running.clear()
        t.reopen();await t.engines.send('target','Newest',[])
        expect(texts(t),by).toEqual([routine,...left,'Newest']);expect(t.limits.hasPaused()).toBe(false)
        t.stop()
      }
    })
  })
  it('does not report a prompt that left as failed when saving afterwards fails',async()=>{
    const t=quotaFixture()
    await t.engines.send('target','First',[])
    t.reopen()
    const flush=vi.spyOn(t.store,'flush').mockImplementation(()=>{throw Error('Disk full')})
    await t.engines.send('target','Second',[])
    flush.mockRestore()
    expect(t.sent).toEqual([['target','First'],['target','Second']]);expect(t.limits.hasPaused()).toBe(false)
    t.stop()
  })
  it('holds mail back behind a prompt of the user that has not reached the engine yet',async()=>{
    const t=quotaFixture(),sent=vi.fn(async(_id:string,_text:string)=>{}),queued={queued:1,unconfirmed:0}
    const summary={...t.engines.summary('target')!,status:'idle' as const,pendingMessages:queued}
    const held=new HeldMail({store:t.store,mailbox:t.mailbox,summary:()=>summary,ready:()=>true,send:sent,failed:()=>{}})
    t.mailbox.deliver('target','m1','source','Note');held.record('target','m1')
    await held.flush('target');expect(sent).not.toHaveBeenCalled();expect(held.has('target')).toBe(true)
    queued.queued=0;await held.flush('target');expect(sent).toHaveBeenCalledExactlyOnceWith('target','Note')
    t.stop()
  })
  it('refuses the first turn of a worker instead of creating a conversation that only waits',async()=>{
    const t=quotaFixture(),before=Object.keys(t.store.state.sessions)
    const start=async(parking?:'automatic')=>t.engines.start({cwd:t.store.dir,accountId:'a',model:'gemini',effort:'high',permissionMode:'plan'},'Mission',[],[],undefined,undefined,undefined,parking)
    expect(t.engines.quotaClosed('a','gemini')).toBe(true)
    await expect(start('automatic')).rejects.toThrow('Quota')
    expect(Object.keys(t.store.state.sessions)).toEqual(before);expect(t.limits.hasPaused()).toBe(false)
    // What the user starts still waits in its own conversation.
    const id=await start();expect(t.limits.get(id)?.pendingPrompt).toBe('Mission')
    t.reopen();expect(t.engines.quotaClosed('a','gemini')).toBe(false)
    t.store.patchAccount('a',{usage:undefined});expect(t.engines.quotaClosed('a','gemini')).toBe(false)
    t.stop()
  })
  it.each([['the reserve',null],['Use full quota',Date.now()+3_600_000]])('never parks an automatic prompt under %s, nor lets it replace the one the user typed',async(_name,fullQuotaUntil)=>{
    const t=quotaFixture()
    if(fullQuotaUntil) {
      t.store.patchPrefs({fullQuotaUntil})
      t.store.patchAccount('a',{usage:{status:'rejected',resetsAt:Math.ceil(Date.now()/1000)+3600,updatedAt:Date.now(),fiveHour:{utilization:1,resetsAt:Math.ceil(Date.now()/1000)+3600}}})
    }
    // Nothing waits yet: refused before any notice or pause.
    await expect(t.automatic('target','Automatic')).rejects.toThrow('Quota')
    expect(t.limits.hasPaused()).toBe(false);expect(t.events).toEqual([])
    await t.engines.send('target','Typed',[])
    await expect(t.automatic('target','Automatic')).rejects.toThrow('Quota')
    expect(t.limits.get('target')?.pendingPrompt).toBe('Typed')
    // Reopened, but the user's prompt has not left yet: it still goes first, alone.
    t.reopen()
    await expect(t.automatic('target','Automatic')).rejects.toThrow('Quota')
    await t.wake()
    expect(t.sent).toEqual([['target','Typed']])
    t.stop()
  })
  it('keeps messages from other conversations in the inbox, says so, and gives them once after the typed prompt',async()=>{
    const t=quotaFixture()
    await t.engines.send('target','Typed',[])
    const first=await t.message(1),second=await t.message(2)
    expect([first.execution,second.execution]).toEqual(['inbox_only','inbox_only'])
    expect((await t.message(1)).execution).toBe('inbox_only')
    await t.held.flush('target')
    expect(t.sent).toEqual([]);expect(t.limits.get('target')?.pendingPrompt).toBe('Typed')
    await t.wake()
    expect(t.sent).toEqual([['target','Typed']])
    t.done('target');await t.held.flush('target');await t.held.flush('target')
    expect(t.sent).toHaveLength(2)
    expect(t.sent[1][1].indexOf('Task 1')).toBeLessThan(t.sent[1][1].indexOf('Task 2'))
    expect((await t.message(1)).execution).toBe('submitted_to_engine')
    t.stop()
  })
  it('sends held mail in batches of a readable size and leaves it pending while the quota is closed',async()=>{
    const t=quotaFixture()
    t.waiting.add('target')
    for(let n=0;n<3;n++)await t.message(n,String(n).repeat(32_000))
    t.waiting.clear()
    await t.held.flush('target')
    expect(t.sent).toEqual([]);expect(t.limits.hasPaused()).toBe(false)
    expect(t.mailbox.records('target').map(item=>item.relayState)).toEqual([undefined,undefined,undefined])
    expect(new Store(t.store.dir).session('target').pendingHeldKeys).toHaveLength(3)
    t.reopen()
    for(let n=0;n<4;n++){await t.held.flush('target');t.done('target')}
    expect(t.sent.map(([,text])=>text.length<=64_000)).toEqual([true,true,true])
    expect(t.sent.map(([,text])=>/0{9}|1{9}|2{9}/.exec(text)![0][0])).toEqual(['0','1','2'])
    expect(t.held.has('target')).toBe(false)
    t.stop()
  })
  it('resumes interrupted work once when the quota reopens, whichever of Recovery and the user came first',async()=>{
    for(const [typed,provider] of [[undefined,'claude'],['before','claude'],['after','claude'],['before','antigravity']] as const) {
      const t=quotaFixture()
      t.store.patchSession('target',{provider:'antigravity',antigravitySessionId:'native'})
      const context=()=>({id:'target',title:'target',accountId:'a',provider,nativeId:'native'})
      t.store.state.recovery={target:{...context(),phase:'pending',at:Date.now()}}
      const recovery=new InterruptedWork({store:t.store,active:()=>[...t.running].map(()=>context()),context,unavailable:()=>undefined,changed:()=>{},
        send:(id,prompt,valid,interactive,messageId)=>t.engines.send(id,prompt,[],[],valid,false,interactive,messageId,'continuation')})
      if(typed==='before')await t.engines.send('target','Typed',[])
      expect(await recovery.resume(['target'])).toMatchObject({failed:0,uncertain:0})
      if(typed==='after')await t.engines.send('target','Typed',[])
      expect(t.sent).toEqual([]);expect(recovery.phase('target')).toBeUndefined()
      await recovery.resume()
      await t.wake()
      // As today, a prompt the user typed is itself the continuation.
      expect(t.sent).toEqual([['target',typed?'Typed':RESUME_INTERRUPTED_PROMPT]])
      t.done('target');await t.wake();expect(t.sent).toHaveLength(1)
      t.stop()
    }
  })
})

describe('one automatic resume per conversation',()=>{
  afterEach(()=>{vi.useRealTimers()})
  async function both() {
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date'],now:Date.parse('2026-12-28T10:00:00Z')})
    const t=quotaFixture(),reset=Math.floor(Date.now()/1000)+3600
    t.store.patchAccount('a',{usage:{status:'rejected',resetsAt:reset,updatedAt:Date.now(),fiveHour:{utilization:1,resetsAt:reset}}})
    const resumes=new QuotaResumes({store:t.store,summary:id=>t.engines.summary(id),pending:()=>false,lastUser:async()=>null,maySteer:()=>true,automatic:id=>t.limits.scheduled(id),
      refresh:()=>t.provider.refresh(),send:t.automatic})
    // Both timers read the same account.
    t.provider.refresh=async()=>{if(Date.now()>=reset*1000)t.store.patchAccount('a',{usage:{status:'allowed',updatedAt:Date.now(),fiveHour:{utilization:t.after,resetsAt:reset+18_000}}})}
    resumes.start()
    const request=(action='schedule',request_id='resume-1',target_id='target')=>resumes.request('source',{action,request_id,target_id},()=>true)
    const at=async(seconds:number)=>{await vi.advanceTimersByTimeAsync(reset*1000+seconds*1000-Date.now());await t.settle()}
    return {t,resumes,request,at,stop:()=>{resumes.dispose();t.stop()}}
  }
  it.each([['the scheduled resume',false],['the quota manager',true]])('sends only the waiting prompt when %s wakes first',async(_name,managerFirst)=>{
    const f=await both()
    expect((await f.request()).state).toBe('scheduled')
    await f.t.engines.send('target','Typed',[])
    if(managerFirst) {
      // Hours before the reset, another reading shows the quota open again.
      await f.t.wake()
      f.t.done('target')
    }
    await f.at(1)
    expect(f.t.sent).toEqual(managerFirst?[['target','Typed']]:[])
    expect((await f.request('status')).state).toBe('skipped')
    await f.at(10)
    expect(f.t.sent).toEqual([['target','Typed']])
    f.t.done('target');await f.at(7200);expect(f.t.sent).toHaveLength(1)
    f.stop()
  })
  it('is never shown as typed by the user, like every other prompt Apex sends by itself',async()=>{
    const f=await both(),{t}=f,prompts=new Map<string,string>()
    /** What one more automatic send gave to the engine. */
    const sent=async(name:string,act:()=>unknown)=>{
      t.done('target');const before=t.sent.length;await act();await t.settle()
      expect(t.sent.length,name).toBe(before+1);prompts.set(name,t.sent.at(-1)![1])
    }
    await f.request();await sent('scheduled quota resume',()=>f.at(10))
    await sent('quota pause that ends',async()=>{
      t.limits.pause({id:'target',provider:'antigravity',accountId:'a',model:'gemini',reason:'reserve',dueAt:Date.now()+3_600_000})
      t.limits.onAccountsUpdated()
    })
    await sent('message from a conversation',()=>t.message(1))
    t.done('target');t.waiting.add('target');await t.message(2);await t.message(3);t.waiting.clear()
    await sent('messages held together',()=>t.held.flush('target'))
    // Recovery, and Claude after a change of account.
    prompts.set('interrupted work',RESUME_INTERRUPTED_PROMPT)
    prompts.set('relaunch',launchPrompt(undefined));prompts.set('relaunch with its own prompt',launchPrompt('Check the queue.'))
    const routine={id:'r',name:'Daily [check]',targetId:'target',prompt:'Check it.',cron:'0 9 * * *',enabled:true,after:1,rank:0,runs:[]} as LocalRoutine
    for(const english of [true,false])prompts.set('routine '+(english?'en':'fr'),routinePrompt(routine,{slot:1e12,at:1e12,code:'abc123',state:'sending'} as RoutineRun,english))
    const organizer=new Orchestration({store:t.store,summaries:()=>['source','target'].map(id=>t.engines.summary(id)!),snapshot:async()=>{throw Error('not used')},place:()=>{},send:async()=>{},changed:()=>{},
      start:async(input,prompt)=>{prompts.set('worker mission',prompt);return input.id!}})
    await organizer.create('source',{request_id:'mission-1',title:'Checks',prompt:'Run the checks.'})
    const chat=Object.assign(Object.create(GitHubBridge.prototype),{commit:()=>{},now:()=>Date.now(),room:{id:'room',sessionId:'target',ref:{repository:'org/room',number:1,url:'https://github.com/org/room/issues/1'},comments:[],attention:[]},
      deps:{enabled:()=>true,summary:()=>({status:'idle'}),hasPending:()=>false,sendToSession:async(_id:string,text:string)=>{prompts.set('Agent Chat instruction',text)}}})
    prompts.set('Agent Chat wake',chat.buildWakePrompt(chat.room,[{id:1,author:'alex',body:'Can we ship?',origin:'peer-human',createdAt:'2026-12-28T09:00:00Z'}]))
    await chat.askRoomAgent('Say hello.')
    // Written inside src/main/index.ts, which only runs in the app.
    for(const [,text] of readFileSync(join(import.meta.dirname,'../src/main/index.ts'),'utf8').matchAll(/`((?:The login for|L’identifiant pour) \$\{request[^`]*)`/g))
      prompts.set('saved login '+text.slice(0,3),text.replace('${request.domains[0]}','example.com').replace('${entry.label}','Work'))
    expect([...prompts.keys()].sort()).toEqual(['Agent Chat instruction','Agent Chat wake','interrupted work','message from a conversation','messages held together','quota pause that ends','relaunch','relaunch with its own prompt',
      'routine en','routine fr','saved login L’i','saved login The','scheduled quota resume','worker mission'])
    const contexts:[string|undefined,string|undefined][]=[[undefined,undefined],['Shared notes',undefined],[undefined,handoffContext([],'/work','Claude')],['Shared notes',handoffContext([],'/work','Claude')],[undefined,importedHandoff({items:[],cwd:'/work'},'Garden')]]
    for(const [name,prompt] of prompts)for(const [project,handoff] of contexts) {
      const shown=visibleProjectPrompt(promptWithProjectContext(prompt,project,handoff))
      expect(['plain','long'],name).not.toContain(parseUserMessage(shown).kind)
    }
    expect(parseUserMessage('Check the queue.').kind).toBe('plain')
    f.stop()
  })
  it('answers with the resume already planned by Apex, and creates none',async()=>{
    const f=await both()
    await f.t.engines.send('target','Typed',[])
    for(const action of ['schedule','status','cancel'])expect(await f.request(action)).toMatchObject({targetId:'target',state:'scheduled',resetAt:'2026-12-28T11:00:00.000Z',note:expect.stringContaining('by itself')})
    expect(f.t.store.state.quotaResumes).toEqual({});expect(f.t.limits.get('target')?.pendingPrompt).toBe('Typed')
    f.stop()
  })
  it('tries again later when the account reopens inside its reserve, instead of saying it was sent',async()=>{
    const f=await both();f.t.after=.92
    await f.request();await f.at(1)
    expect(f.t.sent).toEqual([]);expect(await f.request('status')).toMatchObject({state:'scheduled'})
    f.t.after=.05;await f.at(600)
    expect(f.t.sent).toHaveLength(1);expect((await f.request('status')).state).toBe('submitted')
    f.stop()
  })
})
