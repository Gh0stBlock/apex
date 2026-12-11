// Realistic Jarvis planning context: account and model lists shaped like Apex's real ones.
import type {Account,ModelOption} from '../../src/shared/types'
import type {Plan,PlanContext,PlanSession} from '../../src/shared/jarvis/plan'
import {stripWake} from '../../src/shared/jarvis/fold'

export const NOW=1_800_000_000_000
const claudeModels:ModelOption[]=[
  {value:'default',label:'Default',resolvedModel:'claude-opus-5-5'},
  {value:'fable',label:'Fable',resolvedModel:'claude-fable-5-2',supportsFastMode:true},
  {value:'opus',label:'Opus',resolvedModel:'claude-opus-5-5',supportsFastMode:true},
  {value:'opus[1m]',label:'Opus (1M)',resolvedModel:'claude-opus-5-5'},
  {value:'sonnet',label:'Sonnet',resolvedModel:'claude-sonnet-5-5'},
  {value:'haiku',label:'Haiku',resolvedModel:'claude-haiku-5-5'},
  {value:'claude-fable-5-1',label:'Fable 5.1'}
]
export const accounts:Account[]=[
  {id:'alex',label:'Alex',letter:'J',color:'#d97757',kind:'cli',configDir:null,loggedIn:true,email:'alex@example.com',models:claudeModels,fastMode:{available:true,checkedAt:NOW}},
  {id:'pro',label:'Pro',letter:'N',color:'#333',kind:'profile',configDir:'/x/pro',loggedIn:true,email:'work@example.com',models:claudeModels},
  {id:'perso',label:'Perso',letter:'P',color:'#333',kind:'profile',configDir:'/x/perso',loggedIn:false,models:claudeModels},
  {id:'gpt',label:'ChatGPT',letter:'C',color:'#10a37f',kind:'profile',configDir:'/x/codex',provider:'codex',loggedIn:true,defaultModel:'gpt-5.5',
    models:[{value:'gpt-5.5',label:'GPT-5.5',efforts:['low','medium','high','xhigh'],defaultEffort:'medium'},{value:'gpt-5.5-codex',label:'GPT-5.5 Codex',efforts:['low','medium','high'],defaultEffort:'medium'}]},
  {id:'abli',label:'Abliteration',letter:'A',color:'#555',kind:'profile',configDir:'/x/abli',provider:'abliteration',loggedIn:true,defaultModel:'llama:free',
    models:[{value:'llama:free',label:'Llama free'},{value:'mistral:free',label:'Mistral free'},{value:'opus-api',label:'Opus API'}]}
]
const base={archived:false,lastActivityAt:NOW-3_600_000,model:'opus',effort:'high' as const,permissionMode:'default' as const,fastMode:false,provider:'claude' as const,status:'idle' as const,busy:false,folderId:'dev',folderLabel:'Dev'}
export const sessions:PlanSession[]=[
  {...base,id:'checkout',title:'Fix Stripe checkout',cwd:'/Users/alex/code/web-app',accountId:'alex'},
  {...base,id:'onboarding',title:'Onboarding flow',cwd:'/Users/alex/code/curation-app',accountId:'alex'},
  {...base,id:'webhook',title:'Stripe webhook retries',cwd:'/Users/alex/code/web-app',accountId:'pro',status:'running',busy:true},
  {...base,id:'ops',title:'Daily snapshot SQL',cwd:'/Users/alex/ops/daily-snapshot',accountId:'alex',folderId:'operation',folderLabel:'Operation'},
  {...base,id:'codex',title:'Refactor auth middleware',cwd:'/Users/alex/code/marketing-site',accountId:'gpt',provider:'codex',model:'gpt-5.5',effort:'medium'},
  {...base,id:'free',title:'Abliteration tests',cwd:'/Users/alex/code/abli',accountId:'abli',provider:'abliteration',model:'llama:free',effort:undefined as never},
  {...base,id:'old',title:'Fix Stripe checkout old',cwd:'/Users/alex/code/old',accountId:'alex',archived:true,lastActivityAt:NOW-90*86_400_000}
]
export function context(patch:Partial<PlanContext>={}):PlanContext {
  return {
    now:NOW,wake:true,followUp:false,appFocused:true,sessions,accounts,defaultModel:'claude-opus-5-5',
    folders:[{id:'dev',label:'Dev'},{id:'operation',label:'Operation'},{id:'productivite',label:'Productivité'},{id:'autre',label:'Autre'},{id:'folder:design',label:'Design system'}],
    projects:[{id:'p1',name:'Sample project',cwd:'/Users/alex/code/web-app'}],
    recentCwds:['/Users/alex/code/web-app','/Users/alex/code/curation-app','/Users/alex/projects/apex'],
    shown:{kind:'session',id:'checkout'},
    draft:{accountId:'alex',model:'claude-opus-5-5',effort:'xhigh',permissionMode:'default',fastMode:false,cwd:'/Users/alex/code/web-app'},
    pendingRequest:()=>undefined,countdownSeconds:3,
    ...patch
  }
}

/** Compact, stable description of a plan for golden expectations. */
export function describePlan(plan:Plan):string {
  switch(plan.kind) {
    case 'ignore':return 'ignore'
    case 'say':return `say:${plan.say}`
    case 'control':return `control:${plan.control}`
    case 'pick':return `pick:${plan.index}`
    case 'choice':return `choice:${plan.choice.slot}:${plan.choice.options.map(option=>option.id).join(',')}`
    case 'nav':return ['nav',plan.action,plan.sessionId ?? plan.folderId ?? plan.projectId ?? plan.url ?? plan.text ?? ''].filter((part,index)=>index<2 || part).join(':')
    case 'apply': {
      const parts=[`apply:${plan.target.kind==='session'?plan.target.id:'draft'}${plan.newConversation?'+new':''}`]
      const patch=plan.patch ?? plan.draft
      if(patch && Object.keys(patch).length)parts.push(Object.entries(patch).map(([key,value])=>`${key}=${value}`).join(','))
      if(plan.card) {
        const card=plan.card
        parts.push(`card${card.patch?'['+Object.entries(card.patch).map(([key,value])=>`${key}=${value}`).join(',')+']':''}${card.notes.length?'('+card.notes.join('; ')+')':''}:${card.message ?? ''}${card.confirm?' ?':''}`)
      }
      return parts.join('|')
    }
  }
}

/** Context presets used by the golden corpus. */
export function ctxFor(kind:string|undefined,text:string){
  const wake=stripWake(text)
  const flags:Partial<PlanContext>={wake:wake!==null,followUp:false}
  const patch:Partial<PlanContext>={}
  if(kind==='draft')patch.shown={kind:'draft'}
  if(kind==='followUp'||kind==='announced'||kind==='announcedBackground')flags.followUp=true
  if(kind==='announced')patch.announcedSessionId='onboarding'
  if(kind==='announcedBackground'){patch.announcedSessionId='onboarding';patch.appFocused=false}
  if(kind==='pending')patch.pendingRequest=(id:string)=>id==='checkout'?{requestId:'r1',toolName:'Bash'}:undefined
  if(kind==='freeSession')patch.shown={kind:'session',id:'free'}
  if(kind==='codexSession')patch.shown={kind:'session',id:'codex'}
  if(kind==='busy')patch.sessions=sessions.map(s=>s.id==='checkout'?{...s,busy:true,status:'running'}:s)
  if(kind==='detached')patch.shown={kind:'session',id:'onboarding'}
  return {body:wake ?? text,ctx:context({...patch,...flags})}
}
