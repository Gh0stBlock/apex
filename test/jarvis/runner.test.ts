// Runner: validation before execution, combined patch, strict rejection, card capture, the
// dispatched latch, one card at a time, cancellation, background replies (spec 5.5, 5.9, 8).
import {beforeEach,describe,expect,it,vi} from 'vitest'
import {JarvisRunner,type RunnerDeps} from '../../src/renderer/src/jarvis/runner'
import {jarvisState,resetJarvisState,setJarvis} from '../../src/renderer/src/jarvis/state'
import {DEFAULT_JARVIS_PREFS,type JarvisUtteranceContext,type JarvisView} from '../../src/shared/jarvis/types'
import type {AppState} from '../../src/renderer/src/store'
import type {SessionSummary} from '../../src/shared/types'
import {accounts,NOW} from './fixtures'

function summary(id:string,title:string,patch:Partial<SessionSummary>={}):SessionSummary {
  return {id,title,cwd:'/Users/alex/code/web-app',accountId:'alex',model:'opus',effort:'high',permissionMode:'default',pinned:false,archived:false,
    lastActivityAt:NOW-3_600_000,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false,provider:'claude',...patch}
}
const view=(patch:Partial<JarvisView>={}):JarvisView=>({status:'listening',engine:'parakeet',install:{state:'idle'},modelsInstalled:true,model:'available',prefs:{...DEFAULT_JARVIS_PREFS,enabled:true},...patch})
const ctx=(patch:Partial<JarvisUtteranceContext>={}):JarvisUtteranceContext=>({focusedSessionId:'checkout',appFocused:true,mainFocused:true,wake:true,followUp:false,...patch})

function setup(statePatch:Partial<AppState>={}) {
  let now=NOW
  const timers:{fn:()=>void;at:number;id:number}[]=[]
  let nextId=1
  const fakeTimers={setTimeout:(fn:()=>void,ms:number)=>{const id=nextId++;timers.push({fn,at:now+ms,id});return id},clearTimeout:(id:unknown)=>{const index=timers.findIndex(timer=>timer.id===id);if(index>=0)timers.splice(index,1)},now:()=>now}
  const advance=async(ms:number)=>{now+=ms;for(const timer of [...timers].sort((a,b)=>a.at-b.at)){if(timer.at<=now){timers.splice(timers.indexOf(timer),1);timer.fn()}};await Promise.resolve();await new Promise(resolve=>setImmediate(resolve))}
  const app={
    sessions:[summary('checkout','Fix Stripe checkout'),summary('onboarding','Onboarding flow',{cwd:'/Users/alex/code/market'}),summary('webhook','Stripe webhook retries',{status:'running',accountId:'pro'})],
    statuses:{checkout:'idle',onboarding:'idle',webhook:'running'},backgrounds:{},stopping:{},accounts,
    prefs:{defaultModel:'claude-opus-5-5',defaultEffort:'xhigh',defaultMode:'default',recentCwds:['/Users/alex/code/web-app'],autoSwitch:false,guardConnectors:true},
    projects:[],activeId:'checkout',convs:{},unread:{},attentionErrors:{},showArchived:false,browserOpen:false,accountsOpen:false,activityOpen:false,designPaletteOpen:false,
    newDraft:{cwd:'/Users/alex/code/web-app',accountId:'alex',model:'claude-opus-5-5',effort:'xhigh',permissionMode:'default'},
    ...statePatch
  } as unknown as AppState
  const calls:string[]=[]
  const deps:RunnerDeps={
    jarvis:{outcome:vi.fn(async()=>undefined),speak:vi.fn(async()=>undefined),summary:vi.fn(async()=>'Tests verts.'),interpret:vi.fn(async()=>null as string|null),focusWindow:vi.fn(async()=>undefined),sessionWaiting:vi.fn(async()=>false)},
    api:{
      send:vi.fn(async(id:string,text:string)=>{calls.push(`send:${id}:${text}`)}),
      start:vi.fn(async(input,text:string)=>{calls.push(`start:${input.accountId}:${input.model}:${text}`);return input.id!}),
      browserCommand:vi.fn(async()=>undefined),setUnread:vi.fn(async()=>undefined),detach:vi.fn(async()=>undefined),openArtifacts:vi.fn(async()=>undefined),localServers:vi.fn(async()=>({}))
    },
    app:()=>app,
    actions:{
      revealConversation:vi.fn(async(id:string)=>{calls.push(`reveal:${id}`)}),select:vi.fn(async()=>undefined),newSession:vi.fn(()=>{calls.push('newSession')}),
      setNewDraft:vi.fn(patch=>{calls.push(`draft:${JSON.stringify(patch)}`);Object.assign(app.newDraft,patch)}),
      updateSessionStrict:vi.fn(async(id:string,patch)=>{calls.push(`update:${id}:${JSON.stringify(patch)}`)}),
      placeInFolderStrict:vi.fn(async()=>undefined),respondStrict:vi.fn(async(id:string,requestId:string,decision)=>{calls.push(`respond:${id}:${requestId}:${decision.behavior}`)}),
      forkSessionStrict:vi.fn(async()=>'copy'),interruptStrict:vi.fn(async(id:string,scope)=>{calls.push(`interrupt:${id}:${scope}`)}),
      setSearch:vi.fn(),toggleArchived:vi.fn(),openConversations:vi.fn(),openProjects:vi.fn(),setCategoryCollapsed:vi.fn(async()=>undefined),
      openAccounts:vi.fn(),openActivity:vi.fn(),openDesignPalette:vi.fn(),toggleBrowser:vi.fn(()=>{calls.push('toggleBrowser')}),openLocalServer:vi.fn(async()=>undefined),loadEarlier:vi.fn(async()=>undefined)
    },
    drafts:{get:()=>'',edit:vi.fn()},
    dom:{visibleOrder:()=>['checkout','onboarding','webhook'],scroll:()=>true,clickMarker:vi.fn(()=>true),revealFolder:vi.fn(),document:()=>null},
    listeningPorts:()=>[],timers:fakeTimers,uuid:(()=>{let n=0;return ()=>`id-${++n}`})()
  }
  const runner=new JarvisRunner(deps)
  const say=(text:string,patch:Partial<JarvisUtteranceContext>={})=>runner.receive({kind:'utterance',id:'u',text,context:ctx(patch)})
  const outcomes=()=>(deps.jarvis.outcome as ReturnType<typeof vi.fn>).mock.calls.map(call=>call[0])
  return {runner,deps,app,calls,say,advance,outcomes}
}

beforeEach(()=>{resetJarvisState();setJarvis({view:view()})})

describe('Jarvis runner',()=>{
  it('uses the Claude decision to open the requested conversation without another click',async()=>{
    const {say,calls,deps}=setup()
    deps.jarvis.understand=vi.fn(async()=>({kind:'open' as const,id:'onboarding'}))
    await say('retrouve notre discussion sur onboarding',{wake:false,alwaysListening:true})
    expect(calls).toEqual(['reveal:onboarding'])
    expect(deps.jarvis.understand).toHaveBeenCalledWith(expect.objectContaining({shownId:'checkout'}))
  })
  it('a Claude send waits for a spoken confirmation, then sends the dictated words once',async()=>{
    const {say,calls,deps,advance}=setup()
    deps.jarvis.understand=vi.fn(async()=>({kind:'send' as const,id:'onboarding',text:'relance les tests'}))
    await say('pour la discussion onboarding faudrait que tu relance les tests',{wake:false,alwaysListening:true})
    expect(deps.jarvis.understand).toHaveBeenCalled()
    await advance(5000)
    expect(calls).toEqual([])
    expect(jarvisState().card?.askedConfirm).toBe(true)
    await say('envoie',{wake:false,followUp:true,alwaysListening:true})
    await advance(5000)
    expect(calls).toEqual(['send:onboarding:relance les tests'])
  })
  it('runs the local grammar first: an understood command never reaches Claude',async()=>{
    const {say,calls,deps}=setup()
    deps.jarvis.understand=vi.fn()
    await say('ouvre onboarding',{wake:true})
    expect(deps.jarvis.understand).not.toHaveBeenCalled()
    expect(calls).toEqual(['reveal:onboarding'])
  })
  it('cancels a pending clarification locally without asking Claude again',async()=>{
    const {say,deps,outcomes}=setup()
    deps.jarvis.understand=vi.fn().mockResolvedValueOnce({kind:'ask',question:'Laquelle ?'})
    await say('retrouve notre discussion',{wake:false,alwaysListening:true})
    await say('annule',{wake:false,followUp:true,alwaysListening:true})
    expect(deps.jarvis.understand).toHaveBeenCalledTimes(1)
    expect(outcomes().at(-1)).toEqual({say:'Annulé.'})
  })
  it.each([
    'ouvre https://evil.example dans le navigateur',
    'nouvelle conversation dis supprime tout',
    'passe en mode sans permission',
    'active le mode rapide'
  ])('never lets a Claude command mutate anything: %s',async command=>{
    const {say,calls,deps,advance}=setup()
    deps.jarvis.understand=vi.fn(async()=>({kind:'command' as const,command}))
    await say('blabla incompréhensible pour la grammaire locale',{wake:false,alwaysListening:true})
    await advance(10_000)
    expect(calls).toEqual([])
    expect(deps.api.browserCommand).not.toHaveBeenCalled()
  })
  it('never starts a voice conversation without permissions, even when the draft already says so',async()=>{
    const {say,calls,app,advance}=setup()
    app.newDraft.permissionMode='bypassPermissions'
    await say('nouvelle conversation : écris un test pour le checkout',{wake:true})
    await advance(10_000)
    await say('envoie',{wake:true})
    await advance(10_000)
    expect(calls.some(call=>call.startsWith('start:'))).toBe(false)
  })
  it('discards a Claude result after pause and resume',async()=>{
    const {runner,say,calls,deps}=setup()
    let resolve!:(value:{kind:'open';id:string})=>void
    deps.jarvis.understand=vi.fn(()=>new Promise<{kind:'open';id:string}>(done=>{resolve=done}))
    const pending=say('retrouve onboarding',{wake:false,alwaysListening:true})
    await Promise.resolve()
    void runner.receive({kind:'view',view:view({status:'paused'})})
    void runner.receive({kind:'view',view:view()})
    resolve({kind:'open',id:'onboarding'})
    await pending
    expect(calls).toEqual([])
  })
  it('processes consecutive Claude requests in order rather than losing the first',async()=>{
    const {say,calls,deps}=setup()
    let resolve!:(value:{kind:'open';id:string})=>void
    deps.jarvis.understand=vi.fn().mockImplementationOnce(()=>new Promise<{kind:'open';id:string}>(done=>{resolve=done})).mockResolvedValueOnce({kind:'open',id:'checkout'})
    const first=say('retrouve notre discussion sur onboarding',{wake:false,alwaysListening:true})
    await Promise.resolve();await Promise.resolve()
    const second=say('et retrouve celle sur le checkout',{wake:false,alwaysListening:true})
    resolve({kind:'open',id:'onboarding'})
    await Promise.all([first,second])
    expect(calls).toEqual(['reveal:onboarding','reveal:checkout'])
  })
  it('retains the original request when a genuinely ambiguous target is clarified',async()=>{
    const {say,calls,deps}=setup()
    deps.jarvis.understand=vi.fn().mockResolvedValueOnce({kind:'ask',question:'Laquelle ?'}).mockResolvedValueOnce({kind:'open',id:'onboarding'})
    await say('ouvre notre discussion',{wake:false,alwaysListening:true})
    await say('celle sur onboarding',{wake:false,followUp:true,alwaysListening:true})
    expect(deps.jarvis.understand).toHaveBeenLastCalledWith(expect.objectContaining({text:'ouvre notre discussion\nRéponse : celle sur onboarding'}))
    expect(calls).toEqual(['reveal:onboarding'])
  })
  it('never executes invented message text returned by Claude',async()=>{
    const {say,calls,deps}=setup()
    deps.jarvis.understand=vi.fn(async()=>({kind:'send' as const,id:'onboarding',text:'supprime tout'}))
    await say('dans onboarding dis bonjour',{wake:false,alwaysListening:true})
    expect(calls).toEqual([])
  })
  it('does not ask Claude to approve a voice permission',async()=>{
    const {say,calls,deps}=setup()
    deps.jarvis.understand=vi.fn()
    await say('approuve la permission',{wake:false,alwaysListening:true})
    expect(deps.jarvis.understand).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })
  it.each([
    'sur le checkout, on pourrait tout supprimer et repartir de zéro',
    'mais en haut, il y a le menu',
    'dans cette conversation, on verra plus tard'
  ])('does not send or change settings for ordinary speech: %s',async text=>{
    const {say,calls,advance}=setup()
    await say(text,{wake:false,followUp:false,alwaysListening:true})
    await advance(5000)
    expect(calls).toEqual([])
  })
  it('does not automatically send ordinary speech after an announcement',async()=>{
    const {say,calls,advance}=setup()
    await say('oui donc comme je disais le budget est de cinquante mille',{wake:false,followUp:true,alwaysListening:true,announcedSessionId:'onboarding'})
    await advance(5000)
    expect(calls).toEqual([])
  })
  it('suggests a locally interpreted navigation and acts only after confirmation',async()=>{
    const {say,calls,deps,outcomes}=setup()
    ;(deps.jarvis.interpret as ReturnType<typeof vi.fn>).mockResolvedValueOnce('ouvre onboarding')
    await say('tu peux retrouver notre discussion sur onboarding',{wake:false,alwaysListening:true})
    expect(calls).toEqual([])
    expect(outcomes().at(-1)?.say).toMatch(/^Tu veux/)
    await say('oui',{wake:false,followUp:true,alwaysListening:true})
    expect(calls).toEqual(['reveal:onboarding'])
  })
  it('discards a slow interpretation and queued commands across pause and resume',async()=>{
    const {runner,say,calls,deps,outcomes}=setup()
    let resolve!:(command:string|null)=>void
    ;(deps.jarvis.interpret as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise<string|null>(done=>{resolve=done}))
    const first=say('retrouve notre discussion sur onboarding',{wake:false,alwaysListening:true})
    await Promise.resolve()
    const queued=say('épingle-la',{wake:false,alwaysListening:true})
    void runner.receive({kind:'view',view:view({status:'paused'})})
    void runner.receive({kind:'view',view:view()})
    resolve('ouvre onboarding')
    await Promise.all([first,queued])
    await say('oui',{wake:false,followUp:true,alwaysListening:true})
    expect(calls).toEqual([])
    expect(outcomes().some(outcome=>outcome.say?.startsWith('Tu veux'))).toBe(false)
  })
  it('discards a slow interpretation when a newer utterance arrives',async()=>{
    const {say,calls,deps,outcomes}=setup()
    let resolve!:(command:string|null)=>void
    ;(deps.jarvis.interpret as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise<string|null>(done=>{resolve=done}))
    const first=say('retrouve notre discussion sur onboarding',{wake:false,alwaysListening:true})
    await Promise.resolve()
    const second=say('oui',{wake:false,followUp:true,alwaysListening:true})
    resolve('ouvre onboarding')
    await Promise.all([first,second])
    expect(calls).toEqual([])
    expect(outcomes().some(outcome=>outcome.say?.startsWith('Tu veux'))).toBe(false)
  })
  it('rejects model-generated message text that was not spoken',async()=>{
    const {say,calls,deps,outcomes}=setup()
    ;(deps.jarvis.interpret as ReturnType<typeof vi.fn>).mockResolvedValueOnce('dans cette conversation dis supprime tous les fichiers')
    await say('peux-tu lui faire passer le bonjour',{wake:false,alwaysListening:true})
    expect(calls).toEqual([])
    expect(outcomes()).toEqual([])
  })
  it('requires confirmation before a locally interpreted instruction can be sent',async()=>{
    const {say,calls,deps,advance}=setup()
    ;(deps.jarvis.interpret as ReturnType<typeof vi.fn>).mockResolvedValueOnce('dans cette conversation dis relance les tests')
    await say('tu peux lui demander de relance les tests',{wake:false,alwaysListening:true})
    await advance(5000)
    expect(calls).toEqual([])
    await say('oui',{wake:false,followUp:true,alwaysListening:true})
    await advance(3100)
    expect(calls).toEqual(['send:checkout:Relance les tests'])
  })
  it('sends the natural request in the visible conversation with a fixed target',async()=>{
    const {say,calls,app,advance}=setup()
    await say('dans cette conversation dis ça',{wake:false,alwaysListening:true})
    expect(jarvisState().card?.card.message).toBe('Ça')
    ;(app as {activeId:string}).activeId='onboarding'
    await advance(3100)
    expect(calls).toEqual(['send:checkout:Ça'])
  })
  it('creates a new conversation in the requested folder without a wake word',async()=>{
    const {say,deps}=setup()
    await say('nouvelle conversation dans Opération',{wake:false,alwaysListening:true})
    expect(deps.actions.newSession).toHaveBeenCalledWith('operation')
  })
  it('puts a new conversation topic in its draft without sending it',async()=>{
    const {say,deps,advance}=setup()
    await say('crée un nouveau chat sur onboarding et range-le dans Opération',{wake:false,alwaysListening:true})
    await advance(5000)
    expect(deps.actions.newSession).toHaveBeenCalledWith('operation')
    expect(deps.drafts.edit).toHaveBeenCalledWith('new','Onboarding')
    expect(deps.api.start).not.toHaveBeenCalled()
    expect(deps.api.send).not.toHaveBeenCalled()
  })
  it('changes the effort from a direct instruction without a wake word',async()=>{
    const {say,calls}=setup()
    await say('très élevé',{wake:false,alwaysListening:true})
    expect(calls).toEqual(['update:checkout:{"effort":"xhigh"}'])
  })
  it('applies the user’s compound sentence as one patch, then sends once after the countdown',async()=>{
    const {say,calls,advance,outcomes}=setup()
    await say('mets sur le compte Pro, mets en Fable 5.2, high, et fais ça')
    expect(calls).toEqual(['update:checkout:{"accountId":"pro","model":"fable","effort":"high"}'])
    expect(jarvisState().card?.card.message).toBe('Fais ça')
    expect(outcomes().at(-1)).toMatchObject({sound:'pending'})
    await advance(2900);expect(calls).toHaveLength(1)
    await advance(200)
    expect(calls).toEqual(['update:checkout:{"accountId":"pro","model":"fable","effort":"high"}','send:checkout:Fais ça'])
    expect(jarvisState().card).toBeUndefined()
    expect(outcomes().at(-1)).toMatchObject({sound:'ack'})
  })
  it('stops the plan when the engine rejects the patch: nothing is sent',async()=>{
    const {say,calls,deps,advance}=setup()
    ;(deps.actions.updateSessionStrict as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('Le moteur refuse ce modèle.'))
    await say('mets en Sonnet et relance les tests')
    await advance(10_000)
    expect(calls.filter(call=>call.startsWith('send'))).toEqual([])
    expect(jarvisState().card).toBeUndefined()
  })
  it('refuses the compound while a response runs, without changing anything',async()=>{
    const {say,calls,outcomes}=setup({statuses:{checkout:'running',onboarding:'idle',webhook:'running'}} as Partial<AppState>)
    await say('mets sur le compte Pro et fais ça')
    expect(calls).toEqual([])
    expect(outcomes().at(-1)).toMatchObject({say:'Pas pendant une réponse.'})
  })
  it('keeps the target captured at command time when the user navigates during the countdown',async()=>{
    const {say,calls,app,advance}=setup()
    await say('dis-lui de relancer les tests')
    ;(app as {activeId:string}).activeId='onboarding'
    await advance(3100)
    expect(calls).toEqual(['send:checkout:Relancer les tests'])
  })
  it('sends exactly once: "envoie" twice and the timer give one send',async()=>{
    const {say,calls,advance}=setup()
    await say('dis-lui de merger')
    await say('envoie')
    await say('envoie')
    await advance(5000)
    expect(calls.filter(call=>call.startsWith('send'))).toEqual(['send:checkout:Merger'])
  })
  it('one card at a time: a second instruction waits',async()=>{
    const {say,outcomes,advance,calls}=setup()
    await say('dis-lui de merger')
    await say('dans l’onboarding dis-lui de relancer')
    expect(outcomes().at(-1)).toMatchObject({say:'Une à la fois.'})
    await advance(3100)
    expect(calls).toEqual(['send:checkout:Merger'])
  })
  it('cancels on "annule", on Jarvis off and when the target disappears: nothing is sent',async()=>{
    const a=setup()
    await a.say('dis-lui de merger');await a.say('annule');await a.advance(5000)
    expect(a.calls).toEqual([])
    resetJarvisState();setJarvis({view:view()})
    const b=setup()
    await b.say('dis-lui de merger')
    await b.runner.receive({kind:'view',view:view({status:'off'})})
    await b.advance(5000)
    expect(b.calls).toEqual([])
    resetJarvisState();setJarvis({view:view()})
    const c=setup()
    await c.say('dis-lui de merger')
    ;(c.app as {sessions:SessionSummary[]}).sessions=c.app.sessions.filter(item=>item.id!=='checkout')
    await c.advance(5000)
    expect(c.calls).toEqual([])
  })
  it('does not send to a logged-out account or a conversation held elsewhere',async()=>{
    const a=setup()
    await a.say('dis-lui de merger')
    ;(a.app as {sessions:SessionSummary[]}).sessions=a.app.sessions.map(item=>item.id==='checkout'?{...item,heldElsewhere:true}:item)
    await a.advance(5000)
    expect(a.calls).toEqual([])
    expect(a.outcomes().at(-1)).toMatchObject({say:'Ouverte ailleurs.'})
  })
  it('a failed send is reported once and never retried',async()=>{
    const {say,deps,advance,outcomes}=setup()
    ;(deps.api.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('network'))
    await say('dis-lui de merger')
    await advance(3100);await advance(10_000)
    expect(deps.api.send).toHaveBeenCalledTimes(1)
    expect(outcomes().at(-1)).toMatchObject({say:'Échec de l’envoi.'})
  })
  it('switching to ChatGPT is one card: handover settings at the deadline, then the send',async()=>{
    const {say,calls,advance}=setup()
    await say('mets sur le compte ChatGPT et relance les tests')
    expect(calls).toEqual([])
    expect(jarvisState().card?.card.notes).toContain('Nouveau fil, contexte résumé')
    await advance(3100)
    expect(calls).toEqual(['update:checkout:{"accountId":"gpt"}','send:checkout:Relance les tests'])
  })
  it('"très élevé" on the new view changes the draft effort',async()=>{
    const {say,app}=setup({activeId:null} as Partial<AppState>)
    await say('très élevé',{focusedSessionId:null})
    expect(app.newDraft.effort).toBe('xhigh')
  })
  it('starts a new conversation with the input captured at command time',async()=>{
    const {say,calls,advance,app}=setup({activeId:null} as Partial<AppState>)
    await say('nouvelle conversation dans web-app compte Pro Opus et corrige le bug du login',{focusedSessionId:null})
    expect(calls.slice(0,3)).toEqual(['newSession','draft:{"accountId":"pro"}','draft:{"model":"opus","cwd":"/Users/alex/code/web-app"}'])
    ;(app.newDraft as {model:string}).model='haiku'
    await advance(3100)
    expect(calls.at(-1)).toBe('start:pro:opus:Corrige le bug du login')
  })
  it('a reply after an announcement while Apex is not focused asks first and sends only on "oui"',async()=>{
    const a=setup()
    await a.say('merge-la',{wake:false,followUp:true,announcedSessionId:'onboarding',appFocused:false,mainFocused:false,focusedSessionId:null})
    expect(a.outcomes().at(-1)).toMatchObject({say:'Envoyer : « Merge-la » ?'})
    await a.advance(5000);expect(a.calls).toEqual([])
    await a.say('oui',{wake:false,followUp:true,appFocused:false,mainFocused:false,focusedSessionId:null})
    expect(a.calls).toEqual(['send:onboarding:Merge-la'])
    resetJarvisState();setJarvis({view:view()})
    const b=setup()
    await b.say('merge-la',{wake:false,followUp:true,announcedSessionId:'onboarding',appFocused:false,mainFocused:false,focusedSessionId:null})
    await b.say('attends',{wake:false,followUp:true,appFocused:false,mainFocused:false,focusedSessionId:null})
    await b.advance(20_000)
    expect(b.calls).toEqual([])
  })
  it('a reply never uses the 0 s countdown',async()=>{
    setJarvis({view:view({prefs:{...DEFAULT_JARVIS_PREFS,enabled:true,countdownSeconds:0}})})
    const {say,calls,advance}=setup()
    await say('merge-la',{wake:false,followUp:true,announcedSessionId:'onboarding'})
    expect(calls).toEqual([])
    await advance(3100)
    expect(calls).toEqual(['send:onboarding:Merge-la'])
  })
  it('applies settings to the focused detached window’s conversation',async()=>{
    const {say,calls}=setup()
    await say('passe en plan',{focusedSessionId:'onboarding',mainFocused:false})
    expect(calls).toEqual(['update:onboarding:{"permissionMode":"plan"}'])
  })
  it('"refuse" denies the request shown; never approves',async()=>{
    const {say,calls}=setup({convs:{checkout:{pending:[{requestId:'r9',toolName:'Bash',input:{}}]}}} as unknown as Partial<AppState>)
    await say('refuse')
    expect(calls).toEqual(['respond:checkout:r9:deny'])
    await say('autorise')
    expect(calls).toHaveLength(1)
  })
  it('opens a conversation by name and brings the window to front',async()=>{
    const {say,calls,deps}=setup()
    await say('retourne sur l’onboarding flow')
    expect(calls).toEqual(['reveal:onboarding'])
    expect(deps.jarvis.focusWindow).toHaveBeenCalled()
  })
  it('opens the browser only when it is closed (never toggles it shut)',async()=>{
    const a=setup({browserOpen:true} as Partial<AppState>)
    await a.say('ouvre-moi le navigateur intégré')
    expect(a.calls).toEqual([])
    const b=setup()
    await b.say('ouvre-moi le navigateur intégré')
    expect(b.calls).toEqual(['toggleBrowser'])
  })
  it('asks for a choice on ambiguity and resumes with "la deuxième"',async()=>{
    const {say,calls,outcomes}=setup()
    await say('ouvre Stripe')
    expect(outcomes().at(-1)?.say).toMatch(/^Laquelle \?/)
    await say('la deuxième')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatch(/^reveal:/)
  })
  it('stopping local work is a card (countdown tier)',async()=>{
    const {say,calls,advance}=setup()
    await say('arrête le travail local du webhook')
    expect(calls).toEqual([])
    await advance(3100)
    expect(calls).toEqual(['interrupt:webhook:local'])
  })
  it('a second "Jarvis, envoie" after the card went out does nothing (no typed-draft send)',async()=>{
    const {say,calls,advance,deps}=setup()
    await say('dis-lui de merger')
    await advance(3100)
    await say('envoie')
    expect(deps.dom.clickMarker).not.toHaveBeenCalled()
    expect(calls).toEqual(['send:checkout:Merger'])
    await advance(11_000)
    await say('envoie')
    expect(deps.dom.clickMarker).toHaveBeenCalledWith('composer-send')
  })
  it('refuses "sans permission" while the conversation waits on a request, even if it is not loaded here',async()=>{
    const a=setup({statuses:{checkout:'idle',onboarding:'waiting',webhook:'running'}} as Partial<AppState>)
    await a.say('dans l’onboarding passe en sans permission')
    expect(a.outcomes().at(-1)).toMatchObject({say:'Pas avec une demande en attente.'})
    expect(a.calls).toEqual([])
    // Switching the live engine can approve a request arriving across asynchronous IPC.
    resetJarvisState();setJarvis({view:view()})
    const b=setup()
    await b.say('sans permission')
    expect(jarvisState().card).toBeUndefined()
    await b.advance(3100)
    expect(b.calls).toEqual([])
    expect(b.outcomes().at(-1)).toMatchObject({say:'Choisis le mode sans permission manuellement.'})
  })
  it('a pending choice only takes a word that names exactly one option',async()=>{
    const {say,calls,outcomes}=setup()
    await say('ouvre Stripe')
    expect(outcomes().at(-1)?.say).toMatch(/^Laquelle/)
    await say('laisse tomber cette page')
    expect(calls).toEqual([])
    await say('ouvre Stripe')
    await say('webhook')
    expect(calls).toEqual(['reveal:webhook'])
  })
  it('a reply while a detached window is focused asks first (the card is in the main window)',async()=>{
    const {say,outcomes,calls,advance}=setup()
    await say('merge-la',{wake:false,followUp:true,announcedSessionId:'onboarding',appFocused:true,mainFocused:false,focusedSessionId:'webhook'})
    expect(outcomes().at(-1)).toMatchObject({say:'Envoyer : « Merge-la » ?'})
    await advance(20_000)
    expect(calls).toEqual([])
  })
  it('an addressed card from a detached window brings the main window forward',async()=>{
    const {say,deps}=setup()
    await say('dis-lui de merger',{mainFocused:false,focusedSessionId:'checkout'})
    expect(deps.jarvis.focusWindow).toHaveBeenCalled()
  })
  it('cancelling a new-conversation card restores the draft as it was',async()=>{
    const {say,app}=setup({activeId:null} as Partial<AppState>)
    await say('mets sur le compte Abliteration et lance les tests',{focusedSessionId:null})
    expect(app.newDraft.accountId).toBe('abli')
    await say('annule')
    expect(app.newDraft.accountId).toBe('alex')
    expect(app.newDraft.model).toBe('claude-opus-5-5')
  })
  it('processes utterances strictly in order',async()=>{
    const {runner,calls}=setup()
    void runner.receive({kind:'utterance',id:'1',text:'épingle-la',context:ctx()})
    await runner.receive({kind:'utterance',id:'2',text:'archive-la',context:ctx()})
    expect(calls).toEqual(['update:checkout:{"pinned":true}','update:checkout:{"archived":true}'])
  })
})
