// Resolution and whole-plan validation (spec 5.2, 5.3, 5.5 to 5.7). Pure: no store, no IPC.
// Nothing here executes anything; the renderer's runner executes a validated plan.
import {fold,speechTitle} from './fold'
import {effortValue,modeValue,parse,type NavAction,type Parsed,type SettingSegment} from './grammar'
import {EFFORTS,FALLBACK_MODELS,isApiAccount,providerOf,type Account,type Effort,type ModelOption,type NewSessionInput,type PermissionMode,type SessionPatch,type SessionStatus,type SessionSummary} from '../types'
import {isGrokProvider} from '../grok'
import {providerMode} from '../accountModels'
import {fastModeAvailable} from '../fastMode'

export interface PlanSession extends Pick<SessionSummary,'id'|'title'|'cwd'|'archived'|'lastActivityAt'|'accountId'|'model'|'effort'|'permissionMode'|'fastMode'|'provider'|'projectId'> {
  status:SessionStatus
  folderId:string
  folderLabel:string
  projectName?:string
  busy:boolean
}
export interface DraftState {accountId:string|null;model:string;effort:Effort;permissionMode:PermissionMode;fastMode?:boolean;cwd:string|null;projectId?:string;categoryOverride?:string}

export interface PlanContext {
  now:number
  wake:boolean
  followUp:boolean
  alwaysListening?:boolean
  announcedSessionId?:string
  appFocused:boolean
  /** The main window (where the card shows) has focus. Defaults to appFocused. */
  mainFocused?:boolean
  sessions:PlanSession[]
  accounts:Account[]
  defaultModel:string
  folders:{id:string;label:string}[]
  projects:{id:string;name:string;cwd?:string}[]
  recentCwds:string[]
  shown:{kind:'session';id:string}|{kind:'draft'}
  draft:DraftState
  pendingRequest?:(sessionId:string)=>{requestId:string;toolName:string}|undefined
  countdownSeconds:0|3|5
  /** Choices already made for ambiguous slots ("la deuxième"). */
  overrides?:Record<string,string>
}

type CardTarget = {kind:'session';id:string;title:string} | {kind:'new';input:NewSessionInput;label:string}
export interface Card {
  target:CardTarget
  /** Settings applied at the deadline, before the send (handover, API account, less safe mode, fast mode). */
  patch?:SessionPatch
  notes:string[]
  labels:string[]
  message?:string
  countdown:number
  /** Background reply: ask "Envoyer : « ... » ?" and wait for "oui". */
  confirm:boolean
  /** "Arrête le travail local de <C>": stops background work at the deadline (countdown tier). */
  stopLocal?:boolean
}
export interface Choice {slot:string;options:{id:string;label:string}[]}

export type Plan =
  | {kind:'ignore'}
  | {kind:'say';say:string;error?:boolean}
  | {kind:'control';control:import('./grammar').JarvisControl}
  | {kind:'pick';index:number}
  | {kind:'choice';choice:Choice;text:string}
  | {kind:'nav';action:NavAction;sessionId?:string;folderId?:string;projectId?:string;text?:string;url?:string;focus?:boolean}
  | {kind:'apply';target:{kind:'session';id:string}|{kind:'draft'};patch?:SessionPatch;draft?:Partial<DraftState>;labels:string[];card?:Card;text:string;newConversation?:boolean}

export const SAY={
  notUnderstood:'Pas compris.',notFound:'Pas trouvé.',busy:'Pas pendant une réponse.',never:'Ça, je ne le fais pas à la voix.',
  effort:'Effort indisponible pour ce modèle.',folder:'Dossier introuvable.',pending:'Pas avec une demande en attente.',
  autoCodex:'Mode auto indisponible sur ce compte.',free:'Route gratuite : modèle payant refusé.',fast:'Mode rapide indisponible.',
  noAccount:'Aucun compte choisi.',archived:'Conversation archivée.'
}
const EFFORT_SAY:Record<string,string>={low:'Faible',medium:'Moyen',high:'Élevé',xhigh:'Très élevé',max:'Max',ultra:'Ultra'}
const MODE_SAY:Record<string,string>={default:'Manuel',acceptEdits:'Accepter les modifs',plan:'Plan',auto:'Auto',bypassPermissions:'Sans permission'}
const MODE_RANK:Record<PermissionMode,number>={plan:0,default:1,acceptEdits:2,auto:3,bypassPermissions:4}

// ---- matching helpers ----

function oneEdit(a:string,b:string):boolean {
  if(Math.abs(a.length-b.length)>1)return false
  let i=0,j=0,edits=0
  while(i<a.length && j<b.length) {
    if(a[i]===b[j]){i++;j++;continue}
    if(++edits>1)return false
    if(a.length>b.length)i++
    else if(b.length>a.length)j++
    else {i++;j++}
  }
  return edits+(a.length-i)+(b.length-j)<=1
}
function tokenScore(query:string,candidate:string):number {
  if(query===candidate)return 1
  if(query.length>=4 && candidate.startsWith(query))return 0.8
  if(query.length>=5 && candidate.length>=5 && oneEdit(query,candidate))return 0.6
  return 0
}
const FILLERS=new Set(['la','le','les','l','de','du','des','d','un','une','sur','dans','pour','conversation','projet','celle','celui','travail','truc','qui','avec','a','au','en'])
const words=(value:string):string[]=>fold(value).split(' ').filter(word=>word && !FILLERS.has(word))

/** Conversation matching (spec 5.7). Never picks an unrelated conversation for being recent. */
export function matchConversation(query:string,sessions:readonly PlanSession[],now:number,includeArchived=false):{kind:'match';id:string}|{kind:'choice';ids:string[]}|{kind:'none'} {
  const q=words(query.replace(/\b(?:la conversation|le travail de|le truc de|celle sur|le projet)\b/g,' '))
  if(!q.length)return {kind:'none'}
  const ranked=sessions.filter(session=>includeArchived || !session.archived).map(session=>{
    const base=session.cwd.replace(/\/+$/,'').split('/').pop() ?? ''
    const fields:[string,number][]=[[session.title,1],[session.projectName ?? '',0.6],[base,0.4],[session.folderLabel,0.3]]
    const score=Math.max(...fields.map(([field,weight])=>{
      const tokens=words(field)
      return weight*q.reduce((sum,word)=>sum+Math.max(0,...tokens.map(token=>tokenScore(word,token))),0)/q.length
    }))
    const age=now-session.lastActivityAt
    const boost=age>=0 && age<86_400_000?0.1:age>=0 && age<7*86_400_000?0.05:0
    return {id:session.id,score:score?score+boost+(session.status==='running' || session.status==='waiting'?0.05:0):0}
  }).filter(item=>item.score>=0.3).sort((a,b)=>b.score-a.score || a.id.localeCompare(b.id))
  const best=ranked[0]
  if(!best)return {kind:'none'}
  if(best.score>=0.5 && (!ranked[1] || best.score-ranked[1].score>=0.15))return {kind:'match',id:best.id}
  return {kind:'choice',ids:ranked.slice(0,3).map(item=>item.id)}
}

const FOLDER_ALIASES:Record<string,string>={marketing:'marketing',operation:'operation',operations:'operation',ops:'operation',productivite:'productivite',prod:'productivite',dev:'dev',development:'dev',developpement:'dev',autre:'autre',autres:'autre'}
/** Folder, project or working-folder matching: exact, prefix (4+), one edit (5+). */
function matchNamed<T extends {id:string;name:string}>(query:string,items:readonly T[]):T[] {
  const q=fold(query).replace(/^(?:le |la |les |l )?(?:dossier |projet |repertoire |repo )?/,'').trim()
  if(!q)return []
  const exact=items.filter(item=>fold(item.name)===q || fold(item.name).replace(/ /g,'')===q.replace(/ /g,''))
  if(exact.length)return exact
  const prefix=items.filter(item=>q.length>=4 && fold(item.name).startsWith(q))
  if(prefix.length)return prefix
  return items.filter(item=>q.length>=5 && oneEdit(q.replace(/ /g,''),fold(item.name).replace(/ /g,'')))
}
export function matchFolder(query:string,folders:readonly {id:string;label:string}[]):{id:string;label:string}[] {
  const q=fold(query).replace(/^(?:le |la |les |l )?(?:dossier )?/,'')
  const alias=FOLDER_ALIASES[q]
  if(alias){const found=folders.filter(folder=>folder.id===alias);if(found.length)return found}
  return matchNamed(q,folders.map(folder=>({...folder,name:folder.label})))
}

// ---- model lists as the composer picker builds them ----

export function prettyModel(value:string):string {
  const oneM=/\[1m\]$/i.test(value)
  const parts=value.replace(/\[1m\]$/i,'').replace(/^claude-/,'').split('-').filter(part=>!/^\d{8}$/.test(part))
  const name=parts.filter(part=>!/^\d+$/.test(part)).map(part=>part[0].toUpperCase()+part.slice(1))
  const version=parts.filter(part=>/^\d+$/.test(part)).join('.')
  return `${name.join(' ')}${version?' '+version:''}${oneM?' (1M)':''}`
}
function claudeModelName(option:ModelOption):string|undefined {
  if(/^claude-/i.test(option.value))return prettyModel(option.value)
  const resolved=option.resolvedModel
  if(!resolved || !/^claude-/i.test(resolved))return undefined
  return prettyModel(resolved)+(/\[1m\]$/i.test(option.value) && !/\[1m\]$/i.test(resolved)?' (1M)':'')
}
function previousModelValues(models:readonly ModelOption[]):Set<string> {
  const base=(id:string)=>id.replace(/\[1m\]$/i,''),family=(id:string)=>prettyModel(base(id)).split(' ')[0]
  const latest=new Map<string,string>()
  for(const m of models)if(m.value!=='default' && !/^claude-/i.test(m.value) && m.resolvedModel && /^claude-/i.test(m.resolvedModel))latest.set(family(m.resolvedModel),base(m.resolvedModel))
  const previous=new Set<string>()
  for(const m of models){if(!/^claude-/i.test(m.value))continue;const current=latest.get(family(m.value));if(current && current!==base(m.value))previous.add(m.value)}
  return previous
}
export interface ModelChoice {value:string;label:string;previous:boolean;option?:ModelOption}
/** The account's model list in the picker's order (current first, previous versions last). */
export function modelChoices(account:Account|undefined,defaultModel:string,currentModel?:string):ModelChoice[] {
  const native=providerOf(account)==='claude'
  const list=account?.models?.length?account.models:native?FALLBACK_MODELS:[]
  const previous=native?previousModelValues(list):new Set<string>()
  const entries=list.map(option=>{
    const name=native?claudeModelName(option):undefined
    const label=option.value==='default'?(name?`Par défaut du compte · ${name}`:'Par défaut du compte'):name ?? option.label.replace(/\s*\(recommended\)/i,'')
    return {value:option.value,label,previous:previous.has(option.value),option}
  })
  const out=[...entries.filter(entry=>!entry.previous),...entries.filter(entry=>entry.previous)]
  // The account default, then the current model, go first when the list does not offer them.
  for(const value of [defaultModel==='default'?'':defaultModel,currentModel ?? ''])
    if(native && value && !out.some(entry=>entry.value===value))out.unshift({value,label:prettyModel(value),previous:false,option:undefined as unknown as ModelOption})
  return out
}
export function effortChoices(account:Account|undefined,model:string):Effort[] {
  const option=account?.models?.find(candidate=>candidate.value===model)
  if(providerOf(account)==='codex' || providerOf(account)==='antigravity' || isGrokProvider(providerOf(account)) || isApiAccount(account))return option?.efforts ?? []
  return option?.efforts?.length?option.efforts:EFFORTS
}

function modelTokens(label:string):string[] {return fold(label.replace(/\(1M\)/i,' 1m ').replace(/^Par défaut du compte · /,'')).split(' ').filter(Boolean)}
/** Family + version ("fable 5.2", "opus 1m", "gpt 5.5"); a family alone picks the current entry, not a previous one. */
export function matchModel(query:string,choices:readonly ModelChoice[]):ModelChoice[] {
  const q=fold(query).replace(/\bmodele\b/g,'').replace(/\bgpt (\d)/,'gpt $1').trim().split(' ').filter(Boolean)
  if(!q.length)return []
  const wants1m=q.includes('1m')
  const terms=q.filter(term=>term!=='1m')
  const hits=choices.filter(choice=>{
    const tokens=[...modelTokens(choice.label),...fold(choice.value).split(' ')]
    const has1m=tokens.includes('1m') || /\[1m\]/i.test(choice.value)
    if(wants1m!==has1m)return false
    return terms.every(term=>tokens.some(token=>token===term || (term.length>=4 && token.startsWith(term)) || (term.length>=5 && oneEdit(term,token))))
  })
  if(hits.length<=1)return hits
  // An entry whose label is exactly what was said wins ("GPT 5.5 Codex" over "GPT 5.5").
  const exact=hits.filter(choice=>{const tokens=modelTokens(choice.label);return tokens.length===terms.length+(wants1m?1:0) && terms.every(term=>tokens.includes(term))})
  if(exact.length===1)return exact
  const current=hits.filter(choice=>!choice.previous)
  const pool=current.length?current:hits
  // Equal labels: the picker's first. Different labels among current entries: still a choice unless one is an alias.
  const labels=new Set(pool.map(choice=>choice.label))
  if(labels.size===1)return [pool[0]]
  const aliases=pool.filter(choice=>choice.value!=='default' && !/^claude-/i.test(choice.value))
  if(aliases.length===1)return aliases
  return pool.filter(choice=>choice.value!=='default').slice(0,3)
}

export function matchAccounts(query:string,accounts:readonly Account[]):Account[] {
  const q=fold(query).replace(/^(?:le |la |l )?(?:compte )?/,'').trim()
  if(!q)return []
  const names=(account:Account):string[]=>{
    const out=[fold(account.label),fold(account.letter)]
    if(account.email)out.push(fold(account.email.split('@')[0]))
    if(account.expectedEmail)out.push(fold(account.expectedEmail.split('@')[0]))
    return out.filter(Boolean)
  }
  const exact=accounts.filter(account=>names(account).includes(q))
  if(exact.length)return exact
  const providers:Record<string,string[]>={claude:['claude','anthropic'],codex:['chatgpt','chat gpt','codex','openai','gpt'],antigravity:['antigravity','google','gemini'],grok:['grok','xai','x ai'], 'grok-api':['grok api','xai api'],abliteration:['abliteration'],experiential:['experiential','experientiel']}
  const byProvider=accounts.filter(account=>providers[providerOf(account)]?.includes(q))
  if(byProvider.length)return byProvider
  const prefix=accounts.filter(account=>q.length>=3 && names(account).some(name=>name.startsWith(q)))
  if(prefix.length)return prefix
  return accounts.filter(account=>q.length>=5 && names(account).some(name=>oneEdit(q,name)))
}

// ---- planning ----

interface Settings {account?:Account;model?:string;effort?:Effort;mode?:PermissionMode;fast?:boolean;cwd?:string;projectId?:string;labels:string[]}
type Failure={kind:'say';say:string;error?:boolean}|{kind:'choice';choice:Choice;text:string}

function sessionTitle(context:PlanContext,id:string):string {return context.sessions.find(session=>session.id===id)?.title ?? 'Conversation'}

/** The single match; several: a choice among the first three; none: the `miss` line. */
function single<T extends {id:string}>(found:readonly T[],slot:string,label:(item:T)=>string,miss:string,text:string):{item:T}|Failure {
  if(found.length===1)return {item:found[0]}
  return found.length?{kind:'choice',choice:{slot,options:found.slice(0,3).map(item=>({id:item.id,label:label(item)}))},text}:{kind:'say',say:miss}
}
function folderMatches(query:string,context:PlanContext):{id:string;label:string}[] {return context.overrides?.folder?context.folders.filter(folder=>folder.id===context.overrides!.folder):matchFolder(query,context.folders)}
function workingDirs(context:PlanContext):{id:string;name:string}[] {return [...new Set([...context.recentCwds,...context.projects.flatMap(project=>project.cwd?[project.cwd]:[])])].map(path=>({id:path,name:path.replace(/\/+$/,'').split('/').pop() ?? path}))}
/** The account's own default model, as the picker selects it when the account changes. */
function accountDefaultModel(account:Account,context:PlanContext):string {return providerOf(account)==='claude'?context.defaultModel:account.defaultModel ?? account.models?.[0]?.value ?? ''}

/** Plans one utterance. `text` is the transcript after the wake word (or the follow-up text). */
export function planUtterance(text:string,context:PlanContext):Plan {
  const parsed=parse(text,{wake:context.wake || context.alwaysListening===true})
  return planParsed(parsed,text,context)
}

export function planParsed(parsed:Parsed,text:string,context:PlanContext):Plan {
  const say=(value:string,error=false):Plan=>({kind:'say',say:value,error})
  const notUnderstood=():Plan=>context.wake?say(SAY.notUnderstood):{kind:'ignore'}
  switch(parsed.kind) {
    case 'empty':return context.wake?{kind:'control',control:'wake'}:{kind:'ignore'}
    case 'control':return {kind:'control',control:parsed.control}
    case 'choice':return {kind:'pick',index:parsed.index}
    case 'never':return say(SAY.never)
    case 'nav':return planNav(parsed,text,context)
    case 'unknown': {
      // A reply after an announcement: the whole utterance is the message to that conversation.
      if(context.wake && parsed.splits?.length) {
        // Shortest target first: "l'onboarding" before "l'onboarding relance les".
        for(const split of [...parsed.splits].reverse()) {
          const found=matchConversation(split.target,context.sessions,context.now)
          if(found.kind==='match')return planCompound({kind:'compound',target:split.target,settings:[],message:split.message},text,context)
        }
      }
      if(context.announcedSessionId && !context.wake && /^(?:merge|relance|corrige|continue|reprends|verifie|lance|ajoute|fais)\b/.test(fold(parsed.original)))return planCompound({kind:'compound',settings:[],message:cleanReply(parsed.original)},text,context)
      // On the new-conversation view, an addressed unparsed instruction starts a conversation.
      if(context.wake && context.shown.kind==='draft' && !parsed.targetClause && parsed.original.trim().split(/\s+/).length>=2)
        return planCompound({kind:'compound',settings:[],message:cleanReply(parsed.original)},text,context)
      return notUnderstood()
    }
    case 'compound':return planCompound(parsed,text,context)
  }
}

function cleanReply(value:string):string {
  const text=value.trim().replace(/^[\s,;:.!?-]+/,'')
  return text?text[0].toLocaleUpperCase('fr-FR')+text.slice(1):''
}

function resolveSession(query:string,context:PlanContext,slot:string,text:string,includeArchived=false):{id:string}|Failure {
  const override=context.overrides?.[slot]
  if(override && context.sessions.some(session=>session.id===override))return {id:override}
  const result=matchConversation(query,context.sessions,context.now,includeArchived || /archivee?s?\b/.test(fold(query)))
  if(result.kind==='match')return {id:result.id}
  if(result.kind==='choice')return {kind:'choice',choice:{slot,options:result.ids.map(id=>({id,label:sessionTitle(context,id)}))},text}
  return {kind:'say',say:SAY.notFound}
}
function shownSessionId(context:PlanContext):string|undefined {return context.shown.kind==='session'?context.shown.id:undefined}

function planNav(parsed:Extract<Parsed,{kind:'nav'}>,text:string,context:PlanContext):Plan {
  const {action,slot}=parsed
  const nav=(extra:Omit<Extract<Plan,{kind:'nav'}>,'kind'|'action'>={}):Plan=>({kind:'nav',action,...extra})
  const target=(required=true):{id:string}|Failure|undefined=>{
    if(slot && !/^(?:la|le|ca|celle ci|celui ci|ici)$/.test(slot))return resolveSession(slot,context,'conversation',text)
    if(/celle qui vient de finir/.test(slot ?? '') && context.announcedSessionId)return {id:context.announcedSessionId}
    const shown=shownSessionId(context)
    if(shown)return {id:shown}
    return required?{kind:'say',say:SAY.notFound}:undefined
  }
  const withTarget=(build:(id:string)=>Plan,required=true):Plan=>{
    const found=target(required)
    if(!found)return build('')
    if('kind' in found)return found
    return build(found.id)
  }
  switch(action) {
    case 'newConversation': {
      if(!slot)return nav({text:parsed.original})
      const found=single(folderMatches(slot,context),'folder',folder=>folder.label,SAY.folder,text)
      return 'kind' in found?found:nav({folderId:found.item.id,text:parsed.original})
    }
    case 'openConversation': {
      const query=slot ?? ''
      const result=matchConversation(query,context.sessions,context.now,/archivee?s?\b/.test(fold(query)))
      const id=context.overrides?.conversation || (result.kind==='match'?result.id:undefined)
      if(id)return nav({sessionId:id,focus:true})
      const folders=matchFolder(query,context.folders)
      if(folders.length===1)return {kind:'nav',action:'showFolder',folderId:folders[0].id,focus:true}
      if(result.kind==='choice')return {kind:'choice',choice:{slot:'conversation',options:result.ids.map(id=>({id,label:sessionTitle(context,id)}))},text}
      return {kind:'say',say:SAY.notFound}
    }
    case 'showFolder':case 'foldFolder': {
      const override=context.overrides?.folder
      if(override)return nav({folderId:override,focus:action==='showFolder'})
      const found=single(matchFolder(slot ?? '',context.folders),'folder',folder=>folder.label,SAY.folder,text)
      return 'kind' in found?found:nav({folderId:found.item.id,focus:action==='showFolder'})
    }
    case 'openProject': {
      const projects=context.overrides?.project?context.projects.filter(project=>project.id===context.overrides!.project):matchNamed(slot ?? '',context.projects)
      const found=single(projects,'project',project=>project.name,SAY.notFound,text)
      return 'kind' in found?found:nav({projectId:found.item.id,focus:true})
    }
    case 'search':case 'browserFind':case 'click':return nav({text:parsed.original ?? slot ?? ''})
    case 'browserNavigate':return nav({url:`https://${(slot ?? '').replace(/ point /g,'.').trim().replace(/\s+/g,'.')}`})
    case 'write': {
      if(!context.wake && !context.followUp && !context.alwaysListening)return {kind:'ignore'}
      return nav({text:parsed.original ?? slot ?? ''})
    }
    case 'rename': {
      const id=shownSessionId(context)
      if(!id)return {kind:'say',say:SAY.notFound}
      return nav({sessionId:id,text:(parsed.original ?? slot ?? '').slice(0,200)})
    }
    case 'sendDraft':return context.wake?nav():{kind:'ignore'}
    case 'markRead':case 'markUnread':case 'detach':case 'stopResponse':case 'stopLocal':case 'pin':case 'unpin':case 'fork':case 'autoFolder':
      return withTarget(id=>nav({sessionId:id,focus:action==='detach'}))
    case 'archive':return withTarget(id=>nav({sessionId:id}))
    case 'unarchive': {
      if(slot){const found=resolveSession(slot,context,'conversation',text,true);return 'kind' in found?found:nav({sessionId:found.id})}
      return withTarget(id=>nav({sessionId:id}))
    }
    case 'summarize': {
      if(!slot || /^(?:la|le|ca)$/.test(slot)) {
        const id=context.announcedSessionId ?? shownSessionId(context)
        return id?nav({sessionId:id}):{kind:'say',say:SAY.notFound}
      }
      return withTarget(id=>nav({sessionId:id}))
    }
    case 'deny': {
      const id=shownSessionId(context)
      const request=id?context.pendingRequest?.(id):undefined
      if(!id || !request)return {kind:'say',say:SAY.notFound}
      return nav({sessionId:id,text:request.requestId})
    }
    case 'placeFolder': {
      const found=single(folderMatches(slot ?? '',context),'folder',folder=>folder.label,SAY.folder,text)
      if('kind' in found)return found
      const id=shownSessionId(context)
      return id?nav({sessionId:id,folderId:found.item.id}):{kind:'say',say:SAY.notFound}
    }
    case 'openSettings':case 'openActivity':case 'openArtifacts':case 'openDesign':case 'browserOpen':case 'openProjects':
      return nav({focus:true})
    default:return nav()
  }
}

function resolveSettings(segments:SettingSegment[],fast:boolean|undefined,account:Account|undefined,currentModel:string,context:PlanContext,text:string):Settings|Failure {
  const out:Settings={labels:[]}
  let targetAccount=account
  let model=currentModel
  const pending:SettingSegment[]=[]
  // Accounts first: model and effort are validated against the final account.
  for(const segment of segments) {
    let slot=segment.slot
    if(slot==='value') {
      if(effortValue(segment.raw))slot='effort'
      else if(modeValue(segment.raw))slot='mode'
      else if(segment.preposition==='sur' || (matchAccounts(segment.raw,context.accounts).length && !matchModel(segment.raw,modelChoices(targetAccount,context.defaultModel,model)).length))slot='account'
      else slot='model'
    }
    if(slot==='account') {
      // "compte Pro Opus": the account label, then a model in the same slot.
      const tokens=fold(segment.raw).split(' ')
      let found:Account[]=[]
      let rest=''
      for(let cut=tokens.length;cut>0;cut--) {
        found=context.overrides?.account?context.accounts.filter(candidate=>candidate.id===context.overrides!.account):matchAccounts(tokens.slice(0,cut).join(' '),context.accounts)
        if(found.length){rest=tokens.slice(cut).join(' ');break}
      }
      const picked=single(found,'account',account=>account.label,SAY.notFound,text)
      if('kind' in picked)return picked
      targetAccount=picked.item
      out.account=picked.item
      out.labels.push(`Compte ${picked.item.label}`)
      if(rest)pending.push({slot:'value',raw:rest})
      continue
    }
    pending.push({...segment,slot})
  }
  if(out.account && !out.account.loggedIn)return {kind:'say',say:`Compte ${out.account.label} déconnecté.`}
  if(out.account && out.account.id!==account?.id) {
    const sameProvider=providerOf(out.account)===providerOf(account)
    // The account's own default model when the provider changes (as the picker does).
    if(!sameProvider || providerOf(out.account)!=='claude')model=accountDefaultModel(out.account,context)
  }
  for(const segment of pending) {
    if(segment.slot==='effort') {
      const effort=effortValue(segment.raw) as Effort|undefined
      if(!effort)return {kind:'say',say:SAY.effort}
      out.effort=effort
      out.labels.push(EFFORT_SAY[effort])
    } else if(segment.slot==='mode') {
      const mode=modeValue(segment.raw) as PermissionMode|undefined
      if(!mode)return {kind:'say',say:SAY.notUnderstood}
      out.mode=mode
      out.labels.push(MODE_SAY[mode])
    } else if(segment.slot==='model' || segment.slot==='value') {
      const choices=modelChoices(targetAccount,context.defaultModel,model)
      const override=context.overrides?.model
      const found=override?choices.filter(choice=>choice.value===override):matchModel(segment.raw,choices)
      if(found.length>1)return {kind:'choice',choice:{slot:'model',options:found.map(choice=>({id:choice.value,label:choice.label}))},text}
      if(!found.length)return {kind:'say',say:`${spokenModel(segment.raw)} n'est pas sur ce compte.`}
      out.model=found[0].value
      model=found[0].value
      out.labels.push(found[0].label)
    } else if(segment.slot==='cwd') {
      const found=single(matchNamed(segment.raw,workingDirs(context)),'cwd',dir=>dir.name,SAY.folder,text)
      if('kind' in found)return found
      out.cwd=found.item.id
      out.labels.push(found.item.name)
    } else if(segment.slot==='project') {
      const found=single(matchNamed(segment.raw,context.projects),'project',project=>project.name,SAY.notFound,text)
      if('kind' in found)return found
      out.projectId=found.item.id
      out.labels.push(`Projet ${found.item.name}`)
    }
  }
  if(out.effort && !effortChoices(targetAccount,model).includes(out.effort))return {kind:'say',say:SAY.effort}
  if(out.mode && providerMode(providerOf(targetAccount),out.mode)!==out.mode)return {kind:'say',say:SAY.autoCodex}
  if(fast!==undefined) {
    if(fast && !fastModeAvailable(targetAccount,model))return {kind:'say',say:SAY.fast}
    out.fast=fast
    out.labels.push(fast?'Mode rapide':'Mode rapide coupé')
  }
  return out
}
function spokenModel(raw:string):string {
  return raw.replace(/\b1m\b/i,'1M').replace(/\bgpt\b/i,'GPT').replace(/\b\w/g,letter=>letter.toUpperCase()).slice(0,40)
}

function planCompound(parsed:Extract<Parsed,{kind:'compound'}>,text:string,context:PlanContext):Plan {
  if(parsed.incomplete)return context.wake?{kind:'say',say:SAY.notUnderstood}:{kind:'ignore'}
  let target:{kind:'session';id:string}|{kind:'draft'}
  if(parsed.newConversation)target={kind:'draft'}
  else if(parsed.target) {
    if(/^(?:cette conversation|celle ci|ici)$/.test(fold(parsed.target))) {
      if(context.shown.kind!=='session')return {kind:'say',say:SAY.notFound}
      target={kind:'session',id:context.shown.id}
    } else {
      const found=resolveSession(parsed.target,context,'conversation',text)
      if('kind' in found)return found
      target={kind:'session',id:found.id}
    }
  } else if(context.announcedSessionId && parsed.message && !parsed.settings.length && parsed.fast===undefined)target={kind:'session',id:context.announcedSessionId}
  else target=context.shown.kind==='session'?{kind:'session',id:context.shown.id}:{kind:'draft'}

  const segments=[...parsed.settings]
  let newFolder:string|undefined
  if(parsed.newConversation?.where) {
    // "nouvelle conversation dans <D|J|F>": working folder first, then project, then sidebar folder.
    const where=parsed.newConversation.where
    if(matchNamed(where,workingDirs(context)).length)segments.unshift({slot:'cwd',raw:where})
    else if(matchNamed(where,context.projects).length)segments.unshift({slot:'project',raw:where})
    else {
      const folder=single(matchFolder(where,context.folders),'folder',folder=>folder.label,SAY.folder,text)
      if('kind' in folder)return folder
      newFolder=folder.item.id
    }
  }

  if(target.kind==='draft') {
    const draftAccount=context.accounts.find(account=>account.id===context.draft.accountId)
    const resolved=resolveSettings(segments,parsed.fast,draftAccount,context.draft.model,context,text)
    if('kind' in resolved)return resolved
    const draft:Partial<DraftState>={}
    if(resolved.account)draft.accountId=resolved.account.id
    if(resolved.model)draft.model=resolved.model
    if(resolved.effort)draft.effort=resolved.effort
    if(resolved.mode)draft.permissionMode=resolved.mode
    if(resolved.fast!==undefined)draft.fastMode=resolved.fast
    if(resolved.cwd)draft.cwd=resolved.cwd
    if(resolved.projectId)draft.projectId=resolved.projectId
    if(newFolder)draft.categoryOverride=newFolder
    const labels=resolved.labels
    let card:Card|undefined
    if(parsed.message) {
      const accountId=draft.accountId ?? context.draft.accountId
      const account=context.accounts.find(candidate=>candidate.id===accountId)
      if(!account)return {kind:'say',say:SAY.noAccount}
      if(!account.loggedIn)return {kind:'say',say:`Compte ${account.label} déconnecté.`}
      const cwd=draft.cwd ?? context.draft.cwd
      if(!cwd)return {kind:'say',say:SAY.folder}
      // The full input is captured now; draft-level corrections (account default model) are applied by the runner.
      const model=draft.model ?? (draft.accountId && draft.accountId!==context.draft.accountId?accountDefaultModel(account,context):context.draft.model)
      const effort=draft.effort ?? (draft.accountId && draft.accountId!==context.draft.accountId?account.defaultEffort ?? context.draft.effort:context.draft.effort)
      const offered=effortChoices(account,model)
      const finalEffort=offered.length && !offered.includes(effort)?(account.models?.find(option=>option.value===model)?.defaultEffort ?? offered[0]):effort
      const input:NewSessionInput={cwd,accountId:account.id,model,effort:finalEffort,
        permissionMode:providerMode(providerOf(account),draft.permissionMode ?? context.draft.permissionMode),
        fastMode:(draft.fastMode ?? context.draft.fastMode)===true,
        ...((draft.projectId ?? context.draft.projectId)?{projectId:draft.projectId ?? context.draft.projectId}:{}),
        ...((draft.categoryOverride ?? context.draft.categoryOverride)?{categoryOverride:(draft.categoryOverride ?? context.draft.categoryOverride) as NewSessionInput['categoryOverride']}:{})}
      const notes:string[]=[]
      if(isApiAccount(account))notes.push('Facturé sur crédits API')
      if(input.fastMode)notes.push('Mode rapide payant')
      const modelLabel=modelChoices(account,context.defaultModel,model).find(choice=>choice.value===model)?.label ?? model
      card={target:{kind:'new',input,label:`Nouvelle conversation · ${cwd.replace(/\/+$/,'').split('/').pop()} · ${account.label} · ${modelLabel}`},
        notes,labels,message:parsed.message,countdown:countdownFor(context),confirm:needsConfirm(context)}
    }
    return {kind:'apply',target,draft,labels,...(card?{card}:{}),text,...(parsed.newConversation?{newConversation:true}:{})}
  }

  const session=context.sessions.find(candidate=>candidate.id===target.id)
  if(!session)return {kind:'say',say:SAY.notFound}
  const account=context.accounts.find(candidate=>candidate.id===session.accountId)
  const resolved=resolveSettings(segments,parsed.fast,account,session.model ?? context.defaultModel,context,text)
  if('kind' in resolved)return resolved
  const patch:SessionPatch={}
  const notes:string[]=[]
  let countdown=false
  if(resolved.account && resolved.account.id!==session.accountId) {
    if(session.busy)return {kind:'say',say:SAY.busy}
    patch.accountId=resolved.account.id
    const handover=providerOf(resolved.account)!==providerOf(account) || providerOf(resolved.account)==='codex' || providerOf(resolved.account)==='antigravity' || isGrokProvider(providerOf(resolved.account))
    if(handover){countdown=true;notes.push('Nouveau fil, contexte résumé')}
    if(isApiAccount(resolved.account)){countdown=true;notes.push('Facturé sur crédits API')}
  }
  const finalAccount=resolved.account ?? account
  if(resolved.model && resolved.model!==session.model) {
    const current=session.model ?? ''
    if(!resolved.account && current.endsWith(':free') && !resolved.model.endsWith(':free'))return {kind:'say',say:SAY.free}
    patch.model=resolved.model
    const free=resolved.model.endsWith(':free') && (resolved.account || current.endsWith(':free'))
    if(isApiAccount(finalAccount) && !free && !notes.includes('Facturé sur crédits API')){countdown=true;notes.push('Facturé sur crédits API')}
  }
  if(resolved.effort)patch.effort=resolved.effort
  if(resolved.mode && resolved.mode!==session.permissionMode) {
    const pending=context.pendingRequest?.(session.id)
    // Switching to "Sans permission" approves pending requests (sessions.ts): refused while one waits.
    if(resolved.mode==='bypassPermissions' && (pending || session.status==='waiting'))return {kind:'say',say:SAY.pending}
    patch.permissionMode=resolved.mode
    if(MODE_RANK[resolved.mode]>MODE_RANK[session.permissionMode ?? 'default']){countdown=true;notes.push('Moins de garde-fous')}
  }
  if(resolved.fast!==undefined && resolved.fast!==(session.fastMode===true)) {
    patch.fastMode=resolved.fast
    if(resolved.fast){countdown=true;notes.push('Mode rapide payant')}
  }
  const finalModel=patch.model ?? session.model ?? ''
  if(parsed.message && isApiAccount(finalAccount) && !finalModel.endsWith(':free') && !notes.includes('Facturé sur crédits API'))notes.push('Facturé sur crédits API')
  if(parsed.message || countdown) {
    if(session.archived && parsed.message)return {kind:'say',say:SAY.archived}
    const card:Card={target:{kind:'session',id:session.id,title:session.title},...(countdown && Object.keys(patch).length?{patch}:{}),notes,labels:resolved.labels,
      ...(parsed.message?{message:parsed.message}:{}),countdown:countdownFor(context),confirm:needsConfirm(context)}
    return {kind:'apply',target,...(!countdown && Object.keys(patch).length?{patch}:{}),labels:resolved.labels,card,text}
  }
  return {kind:'apply',target,patch,labels:resolved.labels,text}
}

function countdownFor(context:PlanContext):number {
  // Replies without the wake word never use the 0 s countdown.
  return !context.wake && context.countdownSeconds===0?3:context.countdownSeconds
}
/** A reply without the wake word while the main window (where the card shows) is not focused asks first. */
function needsConfirm(context:PlanContext):boolean {return !context.wake && !(context.mainFocused ?? context.appFocused)}

/** "Compte Pro · Fable 5.2 · Élevé · envoyer « Fais ça »" (spec 5.12). */
export function caption(plan:Plan):string|undefined {
  if(plan.kind!=='apply')return undefined
  const parts=[...plan.labels]
  if(plan.card?.message)parts.push(`envoyer « ${plan.card.message.slice(0,80)} »`)
  return parts.join(' · ') || undefined
}
export {speechTitle}
