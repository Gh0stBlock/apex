import {isGoogleAccountId} from '../../shared/antigravity'
import {supportsAutoRouting} from '../../shared/quota'
import {TextDrafts} from './textDrafts'
import {accountMode,accountModel,modelEffort} from '../../shared/accountModels'
import type {NewDraft} from './store'
import {providerOf,PERMISSION_MODES,type Account,type Effort,type PermissionMode} from '../../shared/types'
import {isConversationFolder,type ConversationFolder} from '../../shared/categories'

// Separate the main window and each detached conversation. One window cannot overwrite another's drafts.
const params=new URLSearchParams(typeof location==='undefined'?'':location.search)
const scope=params.get('conversation')?`conversation:${params.get('conversation')}`:params.get('design')?`design:${params.get('design')}`:params.get('artifacts')==='1'?'artifacts':'main'
const prefix=`apex.composer.v1.${encodeURIComponent(scope)}`
const failed=new Set<string>()
let latestSettings:NewDraft|undefined
function read(key:string):unknown {
  try {const text=window.localStorage.getItem(key);return text && text.length<=4*1024*1024?JSON.parse(text):undefined}catch{return undefined}
}
function write(key:string,value:unknown):void {
  try {
    const text=JSON.stringify(value)
    if(text.length>4*1024*1024 || (key.endsWith('.text') && (value as {entries:unknown[]}).entries.length>512))throw Error('Draft storage limit')
    window.localStorage.setItem(key,text);failed.delete(key)
  }catch{failed.add(key)}
}
export const textDrafts=new TextDrafts({read:()=>read(`${prefix}.text`),write:value=>write(`${prefix}.text`,value)})
export function saveNewDraft(draft:NewDraft):void {latestSettings=draft;write(`${prefix}.settings`,isGoogleAccountId(draft.accountId) ? {...draft,antigravityPermissionMode:draft.permissionMode} : draft)}
/** Refuse an update from this window if its current text cannot be saved. */
export function saveComposerDrafts():void {
  textDrafts.flush()
  if(latestSettings)saveNewDraft(latestSettings)
  if(failed.size)throw Error('Impossible d’enregistrer les brouillons texte. Copie-les avant de fermer Apex et libère le stockage local avant Update.')
}
export function restoredNewDraft(fallback:NewDraft,accounts:Account[],projects:{id:string}[],folders:readonly ConversationFolder[]=[],googleDefault:PermissionMode='default'):NewDraft {
  const text=textDrafts.get('new'),saved=read(`${prefix}.settings`) as (Partial<NewDraft> & {antigravityPermissionMode?:PermissionMode})|undefined
  if((!text.text && !text.recovered) || !saved || typeof saved!=='object')return fallback
  const account=accounts.find(account=>account.id===saved.accountId)
  const model=typeof saved.model==='string' && /^[\w.\-[\]:]{1,160}$/.test(saved.model) && (providerOf(account)==='claude' || (account?.provider==='experiential' && saved.model.endsWith(':free')) || account?.models?.some(option=>option.value===saved.model))?saved.model:accountModel(account,fallback.model)
  // Before Google permissions were selectable, saved drafts could contain another provider's default.
  const fallbackMode = account?.provider === 'antigravity' ? googleDefault : fallback.permissionMode
  const mode = account?.provider === 'antigravity' ? saved.antigravityPermissionMode : saved.permissionMode
  const efforts:Effort[]=['low','medium','high','xhigh','max','ultra']
  return {...fallback,
    // A removed account must require a new choice, never silently send the restored prompt elsewhere.
    accountId:account?.id ?? null,
    accountRouting:account && saved.accountRouting==='auto' && supportsAutoRouting(providerOf(account))?'auto':'manual',
    model,fastMode:false,
    cwd:typeof saved.cwd==='string' && saved.cwd.startsWith('/') && saved.cwd.length<=4096 && !/[\u0000-\u001f]/.test(saved.cwd)?saved.cwd:fallback.cwd,
    effort:modelEffort(account,model,efforts.includes(saved.effort as Effort)?saved.effort!:fallback.effort),
    permissionMode:accountMode(account,PERMISSION_MODES.some(option=>option.value===mode)?mode!:fallbackMode),
    projectId:projects.some(project=>project.id===saved.projectId)?saved.projectId:undefined,
    categoryOverride:isConversationFolder(saved.categoryOverride,folders)?saved.categoryOverride:undefined}
}
