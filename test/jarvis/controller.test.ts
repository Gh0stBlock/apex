// Main controller: privacy gate, wake word alone, follow-up window by speech start, continuation
// merge, echo rule, announcements (dedupe, grouping, holds, gap, call digest, PR merged once),
// window recreation, restore at launch, engine fallback, model install (spec 5.1, 5.8, 7, 8).
import {describe,expect,it,vi} from 'vitest'
import {JarvisController,validSummary,type ControllerDeps,type HelperLike,type InstallerLike} from '../../src/main/jarvis/controller'
import type {HelperEvent,HelperRequest} from '../../src/shared/jarvis/protocol'
import {DEFAULT_JARVIS_PREFS,type JarvisMessage,type JarvisPrefs} from '../../src/shared/jarvis/types'
import type {RelaisEvent} from '../../src/shared/types'
import type {PullRequestSnapshot} from '../../src/shared/pullRequests'

/** Continuous listening is opt-in (off by default): these tests cover that chosen mode. */
const CONTINUOUS={listenContinuously:true,pauseDuringCalls:false}

function setup(options:{prefs?:Partial<JarvisPrefs>;models?:boolean;ready?:boolean}={}) {
  let now=1_000_000
  const timers:{fn:()=>void;at:number;id:number}[]=[]
  let next=1
  const fakeTimers={setTimeout:(fn:()=>void,ms:number)=>{const id=next++;timers.push({fn,at:now+ms,id});return id},clearTimeout:(id:unknown)=>{const index=timers.findIndex(timer=>timer.id===id);if(index>=0)timers.splice(index,1)},now:()=>now}
  const advance=(ms:number)=>{const end=now+ms;for(;;){const due=timers.filter(timer=>timer.at<=end).sort((a,b)=>a.at-b.at)[0];if(!due)break;now=Math.max(now,due.at);timers.splice(timers.indexOf(due),1);due.fn()};now=end}
  const sent:HelperRequest[]=[]
  let running=false
  const helper:HelperLike={get running(){return running},start:vi.fn(request=>{running=true;sent.push(request)}),stop:vi.fn(()=>{running=false}),send:vi.fn(request=>{if(!running)return false;sent.push(request);return true}),request:vi.fn(async request=>{sent.push(request);return {type:'summary',id:request.id,text:'Les tests passent et la PR est prête.'} as HelperEvent})}
  const installer:InstallerLike&{events?:(event:HelperEvent)=>void;exit?:(ok:boolean)=>void}={running:false,start:vi.fn(function(this:void,onEvent,onExit){installer.events=onEvent;installer.exit=onExit}),cancel:vi.fn()}
  let prefs:JarvisPrefs={...DEFAULT_JARVIS_PREFS,...options.prefs}
  const delivered:JarvisMessage[]=[]
  let mainReady=options.ready!==false
  const focus={focusedSessionId:'shown' as string|null,appFocused:true,mainFocused:true}
  const visible=new Set<string>()
  let prs:PullRequestSnapshot={pullRequests:[],unavailable:0}
  const deps:ControllerDeps={
    helper,installer,timers:fakeTimers,prefs:()=>prefs,savePrefs:value=>{prefs=value},modelsDir:'/tmp/voice-models',modelsInstalled:()=>options.models!==false,removeModels:vi.fn(),
    focus:()=>focus,visibleFocused:id=>visible.has(id),deliver:message=>{if(message.kind!=='view' && !mainReady)return false;delivered.push(message);return true},
    ensureMainWindow:vi.fn(()=>{mainReady=true}),bringToFront:vi.fn(),broadcastView:vi.fn(),title:id=>({a:'Fix Stripe checkout',b:'Onboarding flow',c:'Daily snapshot',d:'Refonte paiement',e:'Audit build',f:'Tests e2e'} as Record<string,string>)[id] ?? id,
    exists:()=>true,lastFinalText:async()=>'Les tests passent. La PR est prête à relire.',recentSessions:()=>['a'],pullRequests:async()=>prs
  }
  const c=new JarvisController(deps)
  const event=(e:HelperEvent)=>c.helperEvent(e)
  if(mainReady)c.rendererBooted()
  const listen=()=>{c.setEnabled(true);event({type:'listening',on:true})}
  const utter=(text:string,startedAt=now-1500,endedAt=now-100,echo=false)=>{event({type:'speechStart',at:startedAt});event({type:'utterance',id:`u${next++}`,text,startedAt,endedAt,echo})}
  const spoken=()=>sent.filter((request):request is Extract<HelperRequest,{type:'speak'}>=>request.type==='speak').map(request=>request.text)
  const finishSpeech=()=>{for(const request of sent.filter((r):r is Extract<HelperRequest,{type:'speak'}>=>r.type==='speak')){event({type:'speaking',id:request.id,state:'started',startedAt:now});event({type:'speaking',id:request.id,state:'finished',startedAt:now,endedAt:now+800})}}
  const utterances=()=>delivered.filter((message):message is Extract<JarvisMessage,{kind:'utterance'}>=>message.kind==='utterance')
  const turnDone=(id:string,sequence:number,isError=false)=>c.observe({type:'session',sessionId:id,sequence,event:{type:'turn-done',isError}} as RelaisEvent)
  return {c,deps,helper,installer,sent,event,listen,utter,spoken,finishSpeech,utterances,turnDone,advance,focus,visible,setPrs:(value:PullRequestSnapshot)=>{prs=value},now:()=>now,prefs:()=>prefs,setReady:(value:boolean)=>{mainReady=value}}
}

describe('Jarvis controller',()=>{
  it('accepts spoken commands without a wake word at any time while enabled',()=>{
    const t=setup({prefs:CONTINUOUS});t.listen()
    t.utter('ouvre le navigateur')
    expect(t.utterances()).toHaveLength(1)
    expect(t.utterances()[0]).toMatchObject({text:'ouvre le navigateur',context:{wake:false,followUp:false,alwaysListening:true}})
  })
  it('does not say a conversation is done when its turn only started background work',()=>{
    const t=setup();t.listen()
    t.c.observe({type:'session',sessionId:'a',sequence:1,event:{type:'turn-done',isError:false,underWay:true}} as RelaisEvent);t.advance(10_000)
    expect(t.spoken()).toEqual([])
    t.turnDone('a',2);t.advance(10_000)
    expect(t.spoken()).toHaveLength(1)
  })
  it('forwards natural speech without a local classification gate',()=>{
    const t=setup({prefs:CONTINUOUS});t.listen()
    t.utter('on pourrait retrouver la discussion onboarding')
    expect(t.utterances().at(-1)).toMatchObject({text:'on pourrait retrouver la discussion onboarding',context:{wake:false,alwaysListening:true}})
    expect(t.helper.request).not.toHaveBeenCalled()
    t.c.setEnabled(false);t.utter('ouvre onboarding')
    expect(t.utterances()).toHaveLength(1)
  })
  it('handles a contradictory local model flag only for an explicitly phrased request',async()=>{
    const t=setup();t.listen()
    t.event({type:'ready',protocol:1,engine:'parakeet',speech:'available',localeInstalled:true,model:'available'})
    ;(t.helper.request as ReturnType<typeof vi.fn>).mockResolvedValue({type:'interpretation',id:'i',isCommand:false,command:'ouvre onboarding'})
    expect(await t.c.interpret('on pourrait retrouver la discussion onboarding')).toBe('ouvre onboarding')
    expect(await t.c.interpret('la discussion onboarding est intéressante')).toBeNull()
  })
  it('drops speech without the wake word outside the window and forwards addressed commands',()=>{
    const t=setup({prefs:{listenContinuously:false}});t.listen()
    t.utter('je vais faire un café')
    expect(t.utterances()).toEqual([])
    t.utter('Jarvis, ouvre le navigateur')
    expect(t.utterances()).toHaveLength(1)
    expect(t.utterances()[0]).toMatchObject({text:'ouvre le navigateur',context:{wake:true,followUp:false,focusedSessionId:'shown'}})
  })
  it('"Jarvis" alone plays the ack sound and opens the follow-up window',()=>{
    const t=setup();t.listen()
    t.utter('Jarvis.')
    expect(t.sent.some(request=>request.type==='sound' && request.name==='ack')).toBe(true)
    t.advance(3000)
    t.utter('ouvre le navigateur')
    expect(t.utterances().at(-1)).toMatchObject({text:'ouvre le navigateur',context:{wake:false,followUp:true}})
  })
  it('membership uses speech start: a reply started at second 7 counts, one started after the window does not',()=>{
    const t=setup({prefs:{listenContinuously:false}});t.listen()
    t.c.outcome({say:'OK',followUp:true})
    const opened=t.now()
    t.advance(7000)
    t.event({type:'speechStart',at:opened+7000})
    t.advance(2000)
    t.event({type:'utterance',id:'late-text',text:'ferme le navigateur',startedAt:opened+7000,endedAt:opened+8500,echo:false})
    expect(t.utterances().at(-1)?.text).toBe('ferme le navigateur')
    t.advance(20_000)
    t.utter('ferme le navigateur')
    expect(t.utterances()).toHaveLength(1)
  })
  it('merges a command split by a thinking pause ("Jarvis mets en..." then "Fable 5.2")',()=>{
    const t=setup();t.listen()
    t.utter('Jarvis mets en',t.now()-1500,t.now()-100)
    expect(t.utterances()).toEqual([])
    t.advance(800)
    t.utter('Fable 5.2',t.now()-300,t.now()-50)
    expect(t.utterances()).toHaveLength(1)
    expect(t.utterances()[0].text).toBe('mets en Fable 5.2')
  })
  it('merges a command split by a pause without inventing a wake word',()=>{
    const t=setup({prefs:CONTINUOUS});t.listen()
    t.utter('mets en',t.now()-1500,t.now()-100)
    expect(t.utterances()).toEqual([])
    t.advance(800)
    t.utter('Fable 5.2',t.now()-300,t.now()-50)
    expect(t.utterances().at(-1)).toMatchObject({text:'mets en Fable 5.2',context:{wake:false,alwaysListening:true}})
  })
  it('an incomplete command with no continuation within 1.2 s gets "Pas compris."',()=>{
    const t=setup();t.listen()
    t.utter('Jarvis dis-lui')
    t.advance(1300)
    expect(t.spoken()).toContain('Pas compris.')
    expect(t.utterances()).toEqual([])
  })
  it('drops its own speech (echo flag, overlap, or 60 % of the last line) but always accepts "stop"',()=>{
    const t=setup();t.listen()
    t.c.speak('Fix Stripe checkout : terminé.')
    t.advance(10)
    const line=t.sent.find((request):request is Extract<HelperRequest,{type:'speak'}>=>request.type==='speak')!
    t.event({type:'speaking',id:line.id,state:'started',startedAt:t.now()})
    t.event({type:'utterance',id:'e1',text:'Fix Stripe checkout terminé',startedAt:t.now()+100,endedAt:t.now()+900,echo:true})
    expect(t.utterances()).toEqual([])
    t.event({type:'utterance',id:'e2',text:'stop',startedAt:t.now()+200,endedAt:t.now()+500,echo:true})
    expect(t.sent.some(request=>request.type==='cancelSpeech')).toBe(true)
    t.event({type:'speaking',id:line.id,state:'cancelled',startedAt:t.now(),endedAt:t.now()+600})
    t.advance(2000)
    t.event({type:'utterance',id:'e3',text:'Jarvis Fix Stripe checkout terminé',startedAt:t.now()-800,endedAt:t.now()-100,echo:false})
    expect(t.utterances()).toEqual([])
  })
  it('accepts a distinct command spoken over Jarvis and interrupts the current line',()=>{
    const t=setup({prefs:CONTINUOUS});t.listen()
    t.c.speak('Onboarding : terminé.')
    t.advance(10)
    const line=t.sent.find((request):request is Extract<HelperRequest,{type:'speak'}>=>request.type==='speak')!
    t.event({type:'speaking',id:line.id,state:'started',startedAt:t.now()})
    t.event({type:'utterance',id:'barge',text:'ouvre le navigateur',startedAt:t.now()+100,endedAt:t.now()+900,echo:true})
    expect(t.utterances().at(-1)?.text).toBe('ouvre le navigateur')
    expect(t.sent.some(request=>request.type==='cancelSpeech')).toBe(true)
  })
  it('announces a finished turn elsewhere, once, and opens the window on that conversation',()=>{
    const t=setup();t.listen()
    t.turnDone('a',5);t.turnDone('a',5)
    t.advance(100)
    expect(t.spoken()).toEqual(['Fix Stripe checkout : terminé.'])
    t.finishSpeech()
    t.advance(2500)
    t.utter('merge-la',t.now()-900,t.now()-100)
    expect(t.utterances().at(-1)).toMatchObject({text:'merge-la',context:{wake:false,followUp:true,announcedSessionId:'a'}})
  })
  it('stays silent when the conversation is visible in a focused window, or the type is off',()=>{
    const t=setup({prefs:{announce:{...DEFAULT_JARVIS_PREFS.announce,error:false}}});t.listen()
    t.visible.add('a')
    t.turnDone('a',1)
    t.turnDone('b',1,true)
    t.advance(5000)
    expect(t.spoken()).toEqual([])
  })
  it('groups queued "terminé" lines and keeps 4 s between announcements',()=>{
    const t=setup();t.listen()
    t.event({type:'speechStart',at:t.now()})
    t.turnDone('a',1);t.turnDone('b',1);t.turnDone('c',1)
    t.advance(3000)
    expect(t.spoken()).toEqual([])
    t.event({type:'utterance',id:'x',text:'je parle à quelqu’un',startedAt:t.now()-2000,endedAt:t.now(),echo:false})
    t.advance(700)
    expect(t.spoken()).toEqual(['Trois terminées : Fix Stripe checkout, Onboarding flow, Daily snapshot.'])
  })
  it('announces questions and waiting requests once per request id',()=>{
    const t=setup();t.listen()
    const permission=(requestId:string,toolName:string)=>t.c.observe({type:'session',sessionId:'b',event:{type:'permission',request:{requestId,toolName,input:{}}}} as RelaisEvent)
    permission('r1','AskUserQuestion');permission('r1','AskUserQuestion')
    t.advance(10)
    t.finishSpeech()
    permission('r2','Bash')
    t.advance(5000)
    expect(t.spoken()).toEqual(['Onboarding flow te pose une question.','Onboarding flow attend ton accord.'])
  })
  it('holds announcements during a call (microphone released) and gives one line after it',()=>{
    const t=setup({prefs:{pauseDuringCalls:true}});t.listen()
    t.event({type:'micBusy',busy:true,apps:['FaceTime']})
    expect(t.c.view().status).toBe('call')
    t.turnDone('a',1);t.turnDone('b',1)
    t.c.observe({type:'session',sessionId:'c',event:{type:'permission',request:{requestId:'q',toolName:'Bash',input:{}}}} as RelaisEvent)
    t.advance(10_000)
    expect(t.spoken()).toEqual([])
    t.event({type:'micBusy',busy:false,apps:[]})
    t.advance(10)
    expect(t.spoken()).toEqual(['Pendant ton appel : 2 terminées, 1 attend.'])
    expect(t.c.view().status).toBe('listening')
  })
  it('keeps at most five held announcements, dropping the oldest "terminé" first',()=>{
    const t=setup({prefs:{pauseDuringCalls:true}});t.listen()
    t.event({type:'micBusy',busy:true,apps:['Slack']})
    for(const [index,id] of ['a','b','c','d','e','f'].entries())t.turnDone(id,index)
    t.c.observe({type:'session',sessionId:'f',event:{type:'permission',request:{requestId:'q',toolName:'Bash',input:{}}}} as RelaisEvent)
    t.event({type:'micBusy',busy:false,apps:[]})
    t.advance(10)
    expect(t.spoken()).toEqual(['Pendant ton appel : 4 terminées, 1 attend.'])
  })
  it('defaults to wake-word listening that pauses during calls (privacy first)',()=>{
    expect(DEFAULT_JARVIS_PREFS).toMatchObject({listenContinuously:false,pauseDuringCalls:true})
    const t=setup();t.listen()
    t.utter('je vais faire un café')
    expect(t.utterances()).toEqual([])
  })
  it.each(['be quiet','shut up','Jarvis, cancel'])('English stop word "%s" cancels the current line',text=>{
    const t=setup();t.listen()
    t.c.speak('Onboarding : terminé.')
    t.advance(10)
    const line=t.sent.find((request):request is Extract<HelperRequest,{type:'speak'}>=>request.type==='speak')!
    t.event({type:'speaking',id:line.id,state:'started',startedAt:t.now()})
    t.event({type:'utterance',id:'s1',text,startedAt:t.now()+200,endedAt:t.now()+500,echo:true})
    expect(t.sent.some(request=>request.type==='cancelSpeech')).toBe(true)
  })
  it('no longer treats the profanity as a stop phrase',()=>{
    const t=setup();t.listen()
    t.c.speak('Onboarding : terminé.')
    t.advance(10)
    const line=t.sent.find((request):request is Extract<HelperRequest,{type:'speak'}>=>request.type==='speak')!
    t.event({type:'speaking',id:line.id,state:'started',startedAt:t.now()})
    t.event({type:'utterance',id:'s2',text:'ta gueule',startedAt:t.now()+200,endedAt:t.now()+500,echo:true})
    expect(t.sent.some(request=>request.type==='cancelSpeech')).toBe(false)
  })
  it('keeps listening when another app captures audio in continuous mode',()=>{
    const t=setup({prefs:CONTINUOUS});t.listen()
    t.event({type:'micBusy',busy:true,apps:['FaceTime']})
    expect(t.c.view().status).toBe('listening')
    expect(t.helper.start).toHaveBeenCalledWith(expect.objectContaining({pauseDuringCalls:false}))
    t.utter('ouvre le navigateur')
    expect(t.utterances().at(-1)?.text).toBe('ouvre le navigateur')
    t.turnDone('a',7)
    t.advance(5000)
    expect(t.spoken()).toEqual([])
    t.event({type:'micBusy',busy:false,apps:[]})
    t.advance(700)
    expect(t.spoken()).toEqual(['Pendant ton appel : 1 terminée.'])
  })
  it('does not switch Jarvis off when an unaddressed conversation ends with au revoir',()=>{
    const t=setup();t.listen()
    t.utter('bon au revoir')
    expect(t.c.view().status).not.toBe('off')
  })
  it('announces a PR merge once, only after it was seen open',async()=>{
    const t=setup();t.listen()
    const pr=(state:'open'|'merged')=>({pullRequests:[{url:'https://github.com/o/r/pull/1',repository:'o/r',number:1,state}],unavailable:0}) as PullRequestSnapshot
    t.setPrs(pr('merged'));await t.c.pollPullRequests()
    t.setPrs(pr('open'));await t.c.pollPullRequests()
    t.setPrs(pr('merged'));await t.c.pollPullRequests();await t.c.pollPullRequests()
    t.advance(10)
    expect(t.spoken()).toEqual(['Fix Stripe checkout : PR mergée.'])
  })
  it('recreates the main window and delivers after ready, or says Apex is not ready after 5 s',()=>{
    const t=setup({ready:false});t.listen()
    t.c.rendererGone()
    t.utter('Jarvis ouvre les réglages')
    expect(t.deps.ensureMainWindow).toHaveBeenCalled()
    expect(t.utterances()).toEqual([])
    t.c.rendererBooted()
    expect(t.utterances()).toHaveLength(1)
    const u=setup({ready:false});u.listen()
    u.c.rendererGone()
    ;(u.deps.ensureMainWindow as ReturnType<typeof vi.fn>).mockImplementation(()=>undefined)
    u.utter('Jarvis ouvre les réglages')
    u.advance(5100)
    expect(u.spoken()).toContain('Apex n’est pas prêt.')
  })
  it('restores the last state at launch and starts Parakeet when its models are installed',()=>{
    const t=setup({prefs:{enabled:true}})
    t.c.restore()
    expect(t.helper.start).toHaveBeenCalledWith(expect.objectContaining({type:'start',engine:'parakeet',locale:'fr-FR',modelsDir:'/tmp/voice-models'}))
    const off=setup()
    off.c.restore()
    expect(off.helper.start).not.toHaveBeenCalled()
  })
  it('uses Apple with a reason when Parakeet is not downloaded, and falls back on modelMissing',()=>{
    const t=setup({models:false});t.c.setEnabled(true)
    expect(t.helper.start).toHaveBeenCalledWith(expect.objectContaining({engine:'apple'}))
    expect(t.c.view().engineReason).toMatch(/non téléchargé/)
    const u=setup();u.c.setEnabled(true)
    u.event({type:'error',code:'modelMissing',detail:'hash mismatch'})
    expect(u.helper.start).toHaveBeenLastCalledWith(expect.objectContaining({engine:'apple'}))
    expect(u.c.view().engineReason).toMatch(/incomplet/)
  })
  it('reports permission denials with the System Settings path and releases the helper',()=>{
    const t=setup();t.c.setEnabled(true)
    t.event({type:'error',code:'microphoneDenied'})
    expect(t.c.view().status).toBe('error')
    expect(t.c.view().error?.message).toMatch(/Réglages Système/)
    expect(t.helper.stop).toHaveBeenCalled()
  })
  it('times out a start that never listens, and gives up after repeated crashes',()=>{
    const t=setup();t.c.setEnabled(true)
    t.advance(31_000)
    expect(t.c.view().status).toBe('error')
    const u=setup();u.listen()
    u.c.helperCrashed(true)
    expect(u.c.view().status).toBe('starting')
    u.c.helperCrashed(false)
    expect(u.c.view().error?.message).toMatch(/Voix indisponible/)
  })
  it('off stops the helper (microphone released) and pause keeps it off until the button',()=>{
    const t=setup();t.listen()
    t.utter('Jarvis pause')
    t.advance(2000)
    expect(t.c.view().status).toBe('paused')
    expect(t.helper.stop).toHaveBeenCalled()
    t.c.resume()
    expect(t.helper.start).toHaveBeenCalledTimes(2)
    t.c.setEnabled(false)
    expect(t.c.view().status).toBe('off')
    expect(t.prefs().enabled).toBe(false)
  })
  it('installs the speech model on request and reports progress and failure',()=>{
    const t=setup({models:false})
    t.c.installModels()
    expect(t.installer.start).toHaveBeenCalled()
    t.installer.events!({type:'installProgress',bytes:50,total:100})
    expect(t.c.view().install).toMatchObject({state:'downloading',bytes:50,total:100})
    t.installer.events!({type:'installDone',ok:false,detail:'hash mismatch'})
    t.installer.exit!(false)
    expect(t.c.view().install.state).toBe('failed')
    t.c.deleteModels()
    expect(t.deps.removeModels).toHaveBeenCalled()
  })
  it('after Jarvis acts, the window no longer carries a previous announcement',()=>{
    const t=setup();t.listen()
    t.turnDone('a',1);t.advance(10);t.finishSpeech()
    t.advance(1000)
    t.utter('Jarvis ouvre le webhook',t.now()-900,t.now()-100)
    t.c.outcome({say:'OK',followUp:true})
    t.advance(1000)
    t.utter('dis-lui de relancer les tests',t.now()-900,t.now()-100)
    expect(t.utterances().at(-1)?.context.announcedSessionId).toBeUndefined()
  })
  it('does not go deaf after being turned off while speaking',()=>{
    const t=setup();t.listen()
    t.c.speak('Une ligne assez longue pour être interrompue.')
    t.advance(10)
    const line=t.sent.find((request):request is Extract<HelperRequest,{type:'speak'}>=>request.type==='speak')!
    t.event({type:'speaking',id:line.id,state:'started',startedAt:t.now()})
    t.c.setEnabled(false)
    t.c.setEnabled(true);t.event({type:'listening',on:true})
    t.advance(2000)
    t.utter('Jarvis ouvre le navigateur',t.now()-900,t.now()-100)
    expect(t.utterances().at(-1)?.text).toBe('ouvre le navigateur')
  })
  it('a segment with no text does not hold announcements forever',()=>{
    const t=setup();t.listen()
    t.event({type:'speechStart',at:t.now()})
    t.event({type:'speechEnd',at:t.now()+500})
    t.turnDone('a',1)
    t.advance(2000)
    expect(t.spoken()).toEqual(['Fix Stripe checkout : terminé.'])
  })
  it('the continuation only merges the segment that started right after; later speech is sent separately',()=>{
    const t=setup({prefs:CONTINUOUS});t.listen()
    t.utter('Jarvis dis-lui',t.now()-900,t.now()-100)
    t.event({type:'speechStart',at:t.now()+300})
    t.advance(15_000)
    t.event({type:'utterance',id:'late',text:'on regarde ça demain',startedAt:t.now()-1000,endedAt:t.now()-100,echo:false})
    t.advance(10)
    expect(t.utterances()).toHaveLength(1)
    expect(t.utterances()[0].text).toBe('on regarde ça demain')
    expect(t.spoken()).toContain('Pas compris.')
  })
  it('merges when the user resumed before the first half’s text arrived',()=>{
    const t=setup();t.listen()
    const firstStart=t.now()-1500,firstEnd=t.now()-900,second=t.now()-200
    t.event({type:'speechStart',at:firstStart})
    t.event({type:'speechStart',at:second})
    t.event({type:'utterance',id:'one',text:'Jarvis mets en',startedAt:firstStart,endedAt:firstEnd,echo:false})
    t.advance(800)
    t.event({type:'utterance',id:'two',text:'Fable 5.2',startedAt:second,endedAt:t.now()-100,echo:false})
    expect(t.utterances().map(item=>item.text)).toEqual(['mets en Fable 5.2'])
  })
  it('after quit is confirmed, nothing can relaunch the helper',()=>{
    const t=setup();t.listen()
    t.c.dispose()
    t.c.setEnabled(true);t.c.updatePrefs({engine:'apple'});t.c.deleteModels();t.c.installModels()
    expect(t.helper.start).toHaveBeenCalledTimes(1)
    expect(t.installer.start).not.toHaveBeenCalled()
  })
  it('says the voice component is missing when the helper binary is absent',()=>{
    const t=setup()
    ;(t.deps as {helperAvailable?:()=>boolean}).helperAvailable=()=>false
    t.c.setEnabled(true)
    expect(t.c.view().error?.message).toMatch(/Composant vocal absent/)
    expect(t.helper.start).not.toHaveBeenCalled()
  })
  it('summaries use the on-device model reply, validated, with a first-sentence fallback',async()=>{
    const t=setup();t.listen();t.event({type:'ready',protocol:1,engine:'parakeet',speech:'available',localeInstalled:true,model:'available'})
    expect(await t.c.summary('a')).toBe('Les tests passent et la PR est prête.')
    expect(validSummary(null,'Les tests passent. Ensuite on verra.')).toBe('Les tests passent.')
    expect(validSummary('This is an English summary of the work done today','Le build est vert. Rien d’autre.')).toBe('Le build est vert.')
    expect(validSummary('Voir https://github.com/o/r/pull/1 pour le détail du merge','x')).toBe('Voir pour le détail du merge')
  })
})
