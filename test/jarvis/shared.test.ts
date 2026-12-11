// Folding, wake word, speech filter, protocol validation, prefs sanitizing, digest grouping, outcomes.
import {describe,expect,it} from 'vitest'
import {echoOverlap,filterSpeech,fold,speechTitle,stripWake} from '../../src/shared/jarvis/fold'
import {encodeRequest,parseHelperLine} from '../../src/shared/jarvis/protocol'
import {DEFAULT_JARVIS_PREFS,sanitizeJarvisPrefs} from '../../src/shared/jarvis/types'
import {statusGroups,statusLine} from '../../src/renderer/src/jarvis/digest'
import {lastFinalText,sanitizeOutcome} from '../../src/main/jarvis/outcome'
import type {ConversationSnapshot,SessionSummary} from '../../src/shared/types'

describe('Jarvis text folding',()=>{
  it('normalizes heard numbers and accents',()=>{
    expect(fold('Très élevé, Fable cinq virgule deux')).toBe('tres eleve fable 5.2')
    expect(fold('fable 5,2')).toBe('fable 5.2')
    expect(fold('Opus un million')).toBe('opus 1m')
    expect(fold('5 point 2')).toBe('5.2')
  })
  it('finds the wake word within the first three words only, after greetings',()=>{
    expect(stripWake('Jarvis, ouvre le navigateur')).toBe('ouvre le navigateur')
    expect(stripWake('OK Jarvis ouvre le navigateur')).toBe('ouvre le navigateur')
    expect(stripWake('Jarvi, ouvre-moi le navigateur intégré.')).toBe('ouvre-moi le navigateur intégré.')
    expect(stripWake('jar vis statut')).toBe('statut')
    expect(stripWake('Djarvis statut')).toBe('statut')
    expect(stripWake('je dis à Jarvis de se taire')).toBeNull()
    expect(stripWake('Jarvissien')).toBeNull()
    expect(stripWake('Jarry ouvre')).toBeNull()
  })
  it('filters URLs, paths, code, long tokens and secrets from every spoken line',()=>{
    expect(filterSpeech('Voir https://github.com/o/r/pull/1 et /Users/alex/code/x.ts')).toBe('Voir et')
    expect(filterSpeech('Clé sk-abcdefghijklmnop123 utilisée')).toBe('Clé utilisée')
    expect(filterSpeech('`rm -rf` fait')).toBe('fait')
    expect(filterSpeech('https://x.y/z')).toBe('terminé')
    expect(filterSpeech('a'.repeat(30)+' fini')).toBe('fini')
  })
  it('shortens titles for speech and keeps "PR #123"',()=>{
    expect(speechTitle('🚀 Fix: Stripe checkout flow on mobile')).toBe('Fix Stripe checkout flow')
    expect(speechTitle('Review PR #123 for the auth refactor')).toBe('Review PR #123 for')
  })
  it('measures overlap with the last spoken line (echo rule)',()=>{
    expect(echoOverlap('Fix Stripe checkout terminé','Fix Stripe checkout : terminé.')).toBe(1)
    expect(echoOverlap('ouvre le navigateur','Fix Stripe checkout : terminé.')).toBe(0)
  })
})

describe('Jarvis helper protocol',()=>{
  it('validates every event type and rejects bad shapes',()=>{
    expect(parseHelperLine('{"type":"ready","protocol":1,"engine":"parakeet","speech":"available","localeInstalled":true,"model":"available"}')).toMatchObject({type:'ready',model:'available'})
    expect(parseHelperLine('{"type":"ready","protocol":2}')).toBeNull()
    expect(parseHelperLine('{"type":"utterance","id":"a","text":"x","startedAt":1,"endedAt":2,"echo":false}')).toMatchObject({type:'utterance'})
    expect(parseHelperLine('{"type":"utterance","id":"a","text":"x","startedAt":1,"endedAt":2}')).toBeNull()
    expect(parseHelperLine('{"type":"error","code":"microphoneDenied"}')).toEqual({type:'error',code:'microphoneDenied'})
    expect(parseHelperLine('{"type":"error","code":"other"}')).toBeNull()
    expect(parseHelperLine('{"type":"micBusy","busy":true,"apps":["a","b","c","d","e","f",3]}')).toEqual({type:'micBusy',busy:true,apps:['a','b','c','d','e']})
    expect(parseHelperLine('[1]')).toBeNull()
    expect(parseHelperLine('x'.repeat(70_000))).toBeNull()
  })
  it('encodes requests as single lines and refuses oversized ones',()=>{
    expect(encodeRequest({type:'stop'})).toBe('{"type":"stop"}\n')
    expect(()=>encodeRequest({type:'speak',id:'a',text:'x'.repeat(70_000)})).toThrow()
  })
})

describe('Jarvis preferences',()=>{
  it('old profiles without jarvis get defaults: off',()=>{
    expect(sanitizeJarvisPrefs(undefined)).toEqual(DEFAULT_JARVIS_PREFS)
    expect(DEFAULT_JARVIS_PREFS.enabled).toBe(false)
  })
  it('validates types and ranges and drops unknown keys',()=>{
    const value=sanitizeJarvisPrefs({enabled:'yes',followUpSeconds:99,ack:'loud',countdownSeconds:4,announce:{done:false,extra:true},voiceApprovals:true,engine:'whisper',voice:'com.apple.voice.premium.fr-FR.Thomas'})
    expect(value).toEqual({...DEFAULT_JARVIS_PREFS,followUpSeconds:20,announce:{...DEFAULT_JARVIS_PREFS.announce,done:false},voice:'com.apple.voice.premium.fr-FR.Thomas'})
    expect(sanitizeJarvisPrefs({followUpSeconds:1}).followUpSeconds).toBe(4)
    expect(sanitizeJarvisPrefs({voice:'../../x y'}).voice).toBeUndefined()
  })
  it('keeps an explicit call preference and defaults to wake-word listening that pauses during calls',()=>{
    expect(sanitizeJarvisPrefs({enabled:true,pauseDuringCalls:true})).toMatchObject({enabled:true,listenContinuously:false,pauseDuringCalls:true})
    expect(sanitizeJarvisPrefs({enabled:true})).toMatchObject({listenContinuously:false,pauseDuringCalls:true})
    expect(sanitizeJarvisPrefs({listenContinuously:true,pauseDuringCalls:false})).toMatchObject({listenContinuously:true,pauseDuringCalls:false})
  })
})

describe('Jarvis status and digest',()=>{
  const s=(id:string,title:string,status:SessionSummary['status'],at:number):SessionSummary=>({id,title,status,lastActivityAt:at,cwd:'/x',accountId:'a',pinned:false,archived:false,source:'relais',hasTranscript:true,heldElsewhere:false})
  it('builds the counts line from statuses and unread state',()=>{
    const list=[s('a','Fix Stripe checkout','waiting',5),s('b','Onboarding flow','waiting',4),s('c','Daily snapshot','idle',3),s('d','Audit','idle',2),s('e','Tests e2e','idle',1),s('f','Build','running',0)]
    const groups=statusGroups(list,{},{c:true,d:true,e:true})
    expect(statusLine(groups)).toBe('Deux attendent : Fix Stripe checkout, Onboarding flow. Trois terminées. Une en cours.')
    expect(statusLine(statusGroups([],{},{}))).toBe('Rien en cours.')
  })
})

describe('Jarvis outcomes',()=>{
  it('caps and filters renderer outcomes',()=>{
    expect(sanitizeOutcome({say:'Voir https://x.y/z maintenant',sound:'boom',followUp:'yes',closeFollowUp:true})).toEqual({say:'Voir maintenant',closeFollowUp:true})
    expect(sanitizeOutcome('x')).toEqual({})
  })
  it('reads the last final assistant text of the last turn only',()=>{
    const snapshot={id:'a',hiddenBefore:0,status:'idle',draft:null,items:[{kind:'user',id:'1',text:'go'},{kind:'text',id:'2',text:'progress',phase:'progress'},{kind:'text',id:'3',text:'Fini.',phase:'final'}]} as ConversationSnapshot
    expect(lastFinalText(snapshot)).toBe('Fini.')
    expect(lastFinalText({...snapshot,items:[{kind:'text',id:'0',text:'old'},{kind:'user',id:'1',text:'go'}]} as ConversationSnapshot)).toBeUndefined()
  })
})
