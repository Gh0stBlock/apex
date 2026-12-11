import {providerOf,type Account} from './types'
import type {RuntimeInstall} from './managedRuntimes'

export interface AccountLocalTools {localTools:string[];mcpConfigPath?:string}
export interface AccountSetupCheck {accountId:string;identity:string;checkedAt:number;cloudAccess:'verified'|'unavailable'|'unsupported';cloudError?:string;connectors:string[];connectorError?:string;localTools?:string[];mcpConfigPath?:string}
export interface CloudSelectionState {accountId:string;state:'selecting'|'selected'|'cancelled'|'error';environmentId?:string;error?:string}
export interface SetupSnapshot {claudeAvailable:boolean;codexAvailable:boolean;defaultCwd:string;checks:AccountSetupCheck[];selections:CloudSelectionState[];installations?:RuntimeInstall[];accountTools?:Record<string,AccountLocalTools>}

const INTERNAL_MCP_SERVERS=new Set(['relais_browser','apex_browser','apex'])
const KNOWN_TOOL_LABELS:Record<string,string>={
  github:'GitHub',gitlab:'GitLab',gmail:'Gmail',slack:'Slack',notion:'Notion',linear:'Linear',jira:'Jira',
  figma:'Figma',sentry:'Sentry',vercel:'Vercel',postgres:'Postgres',postgresql:'PostgreSQL',supabase:'Supabase',
  stripe:'Stripe',google_drive:'Google Drive',gdrive:'Google Drive',google_calendar:'Google Calendar',
  playwright:'Playwright',puppeteer:'Puppeteer',context7:'Context7',filesystem:'Filesystem',memory:'Memory'
}

export function isInternalMcpServer(name:string):boolean {
  return INTERNAL_MCP_SERVERS.has(name.trim().toLowerCase())
}

export function formatToolName(raw:string):string {
  const clean=raw.trim().replace(/^claude\.ai\s+/i,'')
  if(!clean)return ''
  const key=clean.toLowerCase().replace(/[-\s]+/g,'_')
  if(KNOWN_TOOL_LABELS[key])return KNOWN_TOOL_LABELS[key]
  if(/[A-Z]/.test(clean))return clean
  return clean.split(/[_-]+/).filter(Boolean).map(part=>part[0].toUpperCase()+part.slice(1)).join(' ')
}

export function mergeConnectedTools(connectors?:readonly string[],localTools?:readonly string[]):string[] {
  const seen=new Set<string>(),out:string[]=[]
  for(const raw of [...(connectors ?? []),...(localTools ?? [])]){
    const label=formatToolName(raw)
    const key=label.toLowerCase()
    if(!label || seen.has(key))continue
    seen.add(key);out.push(label)
  }
  return out
}
export const accountSetupIdentity=(account:Account):string=>JSON.stringify([account.id,providerOf(account),account.email,account.orgId,account.configDir])
export function expectedAccountEmail(value:unknown):string|undefined {
  if(value===undefined || value==='')return undefined
  if(typeof value!=='string' || value.trim().length>320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()))throw new Error('Adresse email attendue invalide.')
  return value.trim()
}
export const matchesExpectedEmail=(account:Account):boolean=>!account.expectedEmail || account.expectedEmail.toLowerCase()===account.email?.toLowerCase()
/** A connected API/Codex account also needs an available model before its first message. */
export const setupAccountReady=(account:Account):boolean=>account.loggedIn && !account.loginPending && matchesExpectedEmail(account) && (providerOf(account)==='claude' || !!account.models?.length)
