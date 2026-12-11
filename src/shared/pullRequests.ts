import type {Item, ItemPatch} from './types'
import {visibleProjectPrompt} from './projects'

export type PullRequestState = 'open' | 'draft' | 'closed' | 'merged'
export interface PullRequestRef {url: string; repository: string; number: number}
export interface PullRequestStatus extends PullRequestRef {
  state: PullRequestState
  base: string
  head: string
  checkedAt: number
  stale?: boolean
}
export interface PullRequestSnapshot {pullRequests: PullRequestStatus[]; unavailable: number}
export const MAX_PR_REFERENCES = 8

/** Only canonical public-host PR identities can become GitHub API paths. No shorthand guesses. */
export function pullRequestRef(value: string): PullRequestRef | undefined {
  if (value.length > 2048) return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password || url.port) return undefined
    const match = /^\/([a-z\d](?:[a-z\d-]{0,38}))\/([a-z\d_.-]{1,100})\/pull\/([1-9]\d{0,8})(?:\/(?:files|commits|checks))?\/?$/i.exec(url.pathname)
    if (!match || match[2] === '.' || match[2] === '..') return undefined
    const repository = `${match[1]}/${match[2]}`
    return {url:`https://github.com/${repository}/pull/${match[3]}`,repository,number:Number(match[3])}
  } catch {return undefined}
}

export function pullRequestUrls(text: string): string[] {
  const urls = new Map<string, string>()
  for (const match of text.matchAll(/https:\/\/github\.com\/[^\s<>"'`]+/gi)) {
    const ref = pullRequestRef(match[0].replace(/[)\]},.;:!?*_]+$/, ''))
    if (ref) {const key=ref.url.toLowerCase();urls.delete(key);urls.set(key,ref.url)}
  }
  return [...urls.values()].slice(-MAX_PR_REFERENCES)
}

export function itemReferenceTexts(items: (Item | ItemPatch)[]): string[] {
  return items.flatMap((item) => {
    if ((item.kind === 'text' || item.kind === 'user') && typeof item.text === 'string') return [item.kind==='user'?visibleProjectPrompt(item.text):item.text]
    if (item.kind === 'tool' && typeof item.result === 'string') return [item.result]
    return []
  })
}

/** Ignore instructions, images, thinking and tool inputs. A reference never proves a PR state. */
export function transcriptReferenceTexts(entry: any): string[] {
  if (Array.isArray(entry)) return itemReferenceTexts(entry)
  if (!entry || entry.isSidechain) return []
  if (entry.kind) return itemReferenceTexts([entry])
  if (entry.type === 'user' || entry.type === 'assistant') {
    const content=entry.message?.content
    if (typeof content === 'string') return [entry.type==='user'?visibleProjectPrompt(content):content]
    return Array.isArray(content) ? content.flatMap((block: any) => {
      if (block?.type === 'text' && typeof block.text === 'string') return [entry.type==='user'?visibleProjectPrompt(block.text):block.text]
      if (block?.type !== 'tool_result') return []
      if (typeof block.content === 'string') return [block.content]
      return Array.isArray(block.content) ? block.content.flatMap((part: any)=>part?.type==='text' && typeof part.text==='string' ? [part.text] : []) : []
    }) : []
  }
  const payload=entry.payload
  if (entry.type === 'response_item') {
    if (payload?.type==='function_call_output' && typeof payload.output==='string') return [payload.output]
    if (payload?.type==='message' && ['user','assistant'].includes(payload.role) && Array.isArray(payload.content)) return payload.content.flatMap((part:any)=>['input_text','output_text'].includes(part?.type) && typeof part.text==='string' ? [payload.role==='user'?visibleProjectPrompt(part.text):part.text] : [])
  }
  if (entry.type==='event_msg' && ['agent_message','user_message'].includes(payload?.type) && typeof payload.message==='string') return [payload.type==='user_message'?visibleProjectPrompt(payload.message):payload.message]
  return []
}

export function pullRequestIndicator(snapshot: PullRequestSnapshot): PullRequestState | 'mixed' | 'unknown' {
  if (snapshot.unavailable || snapshot.pullRequests.some(pr=>pr.stale)) return 'unknown'
  const states=new Set(snapshot.pullRequests.map(pr=>pr.state))
  return states.size===1 ? snapshot.pullRequests[0].state : states.size ? 'mixed' : 'unknown'
}
