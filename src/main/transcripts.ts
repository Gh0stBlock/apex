// Reading transcripts: a light index (title, folder, dates) for the sidebar, and the full read of
// one conversation when it is opened.

import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import {basename} from 'node:path'
import {setImmediate as yieldToEventLoop} from 'node:timers/promises'
import { applyPatches, isTypedPrompt, normalizeEntry, titleFromPrompt } from '../shared/transcript'
import type { ImageStore } from './images'
import type { Item } from '../shared/types'
import {visibleProjectPrompt} from '../shared/projects'
import {historyLimit} from '../shared/history'
import {conversationSearchTexts} from '../shared/orchestration'
import {readRange} from './engineRuntime'

export interface TranscriptInfo {
  id: string
  path: string
  mtimeMs: number
  size: number
  cwd?: string
  createdAt?: number
  customTitle?: string
  aiTitle?: string
  firstPrompt?: string
  lastPrompt?: string
  /** Bounded recent visible text, kept private in the local index for evolved-task discovery. */
  searchText?:string
}

const HEAD_BYTES = 64 * 1024
const TAIL_BYTES = 256 * 1024
const MAX_READ_BYTES = 40 * 1024 * 1024

/** Complete lines of a chunk: drops a cut first line (when not at file start) and a cut last line. */
export function completeLines(chunk: string, atStart: boolean, atEnd: boolean): string[] {
  const lines = chunk.split('\n')
  if (!atStart) lines.shift()
  if (!atEnd) lines.pop()
  return lines.filter((l) => l.trim())
}

function promptText(e: Record<string, any>): string | undefined {
  if (e.type !== 'user' || e.isMeta || e.isCompactSummary || e.isSidechain) return undefined
  const c = e.message?.content
  if (typeof c === 'string') {const visible=visibleProjectPrompt(c);return isTypedPrompt(visible) ? visible : undefined}
  if (Array.isArray(c)) {
    const t = c.find((b: any) => b?.type === 'text' && typeof b.text === 'string' && isTypedPrompt(visibleProjectPrompt(b.text)))
    return t?.text?visibleProjectPrompt(t.text):undefined
  }
  return undefined
}

/** Reads the first and last bytes of a transcript to find its folder, title and first prompt. */
export async function indexTranscript(path: string, id: string,maxBytes?:number): Promise<TranscriptInfo> {
  const st = await stat(path)
  const size=typeof maxBytes==='number' && Number.isSafeInteger(maxBytes) && maxBytes>=0?Math.min(st.size,maxBytes):st.size
  const info: TranscriptInfo = { id, path, mtimeMs: st.mtimeMs, size,searchText:'' }
  const headLen = Math.min(HEAD_BYTES, size)
  const head = (await readRange(path, 0, headLen)).toString('utf8')
  const scan = (line: string): void => {
    let e: Record<string, any>
    try {
      e = JSON.parse(line)
    } catch {
      return
    }
    for(const text of conversationSearchTexts(e))info.searchText=(info.searchText+'\n'+text).slice(-8000)
    if (!info.cwd && typeof e.cwd === 'string') info.cwd = e.cwd
    if (!info.createdAt && typeof e.timestamp === 'string') {
      const t = Date.parse(e.timestamp)
      if (!Number.isNaN(t)) info.createdAt = t
    }
    if (e.type === 'custom-title' && typeof e.customTitle === 'string') info.customTitle = e.customTitle
    else if (e.type === 'ai-title' && typeof e.aiTitle === 'string') info.aiTitle = e.aiTitle
    else if (e.type === 'last-prompt' && typeof e.lastPrompt === 'string') info.lastPrompt = e.lastPrompt
    else if (!info.firstPrompt) {
      const p = promptText(e)
      if (p) info.firstPrompt = p.slice(0, 400)
    }
  }
  for (const l of completeLines(head, true, headLen >= size)) scan(l)
  if (size > headLen) {
    const tailStart = Math.max(headLen, size - TAIL_BYTES)
    const tail = (await readRange(path, tailStart, size - tailStart)).toString('utf8')
    for (const l of completeLines(tail, tailStart === headLen, true)) scan(l)
  }
  return info
}

export function transcriptTitle(t: TranscriptInfo): string {
  return t.customTitle || t.aiTitle || (t.firstPrompt ? titleFromPrompt(t.firstPrompt) : t.lastPrompt ? titleFromPrompt(t.lastPrompt) : 'Sans titre')
}

/** The conversation as items. Very long transcripts are read from their last 40 MB. */
async function* transcriptLines(path:string,start:number,size:number):AsyncGenerator<{line:string;offset:number}> {
  if(size<=start)return
  let fragments:Buffer[]=[],length=0,offset=start,lineOffset=start
  for await(const bytes of createReadStream(path,{start,end:size-1})){
    const chunk=bytes as Buffer;let at=0,end:number
    while((end=chunk.indexOf(10,at))>=0){
      const piece=chunk.subarray(at,end);fragments.push(piece);length+=piece.length
      yield {line:(fragments.length===1?fragments[0]:Buffer.concat(fragments,length)).toString('utf8').replace(/\r$/,''),offset:lineOffset}
      fragments=[];length=0;at=end+1;lineOffset=offset+at
    }
    if(at<chunk.length){const rest=chunk.subarray(at);fragments.push(rest);length+=rest.length}
    offset+=chunk.length
  }
  if(length)yield {line:Buffer.concat(fragments,length).toString('utf8').replace(/\r$/,''),offset:lineOffset}
}
/** Items of the bytes [start, size). When `start` is not the file start, its first line may be cut and is skipped. */
async function readItems(path:string,start:number,size:number,images?:ImageStore):Promise<{items:Item[];userIds:Set<string>}> {
  const items: Item[] = []
  const index = new Map<string, number>()
  const userIds=new Set<string>()
  let first = true, lines = 0
  for await (const {line,offset} of transcriptLines(path,start,size)) {
    // Even an asynchronous file read can process thousands of already-buffered lines without
    // yielding to UI requests or engine events. Give the main process a turn regularly.
    if(++lines % 128===0)await yieldToEventLoop()
    if (first && start > 0) {
      first = false
      continue
    }
    first = false
    if (!line.trim()) continue
    let e: unknown
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    const patches = normalizeEntry(e, images?.native,`native:${basename(path)}:${offset}`)
    for(const patch of patches)if(patch.kind==='user')userIds.add(patch.id)
    applyPatches(items, index, images ? images.enrich(patches) : patches)
  }
  return {items,userIds}
}
export async function readConversation(path: string, images?: ImageStore,requestedLimit?:number): Promise<{ items: Item[]; hiddenBefore: number; cutOff: boolean;userIds:string[] }> {
  const limit=historyLimit(requestedLimit)
  const st = await stat(path)
  const start = Math.max(0, st.size - MAX_READ_BYTES)
  const {items,userIds}=await readItems(path,start,st.size,images)
  const hiddenBefore = Math.max(0, items.length - limit)
  return { items: hiddenBefore ? items.slice(hiddenBefore) : items, hiddenBefore, cutOff: start > 0,userIds:[...userIds] }
}

/** Where a transcript ended at one moment. The CLI only appends, so what it writes later starts at or after `size`. */
export interface TranscriptMark {path:string;ino:number;size:number}
/**
 * The items written since `mark` (for example the echo of a message sent after it), reading only that tail.
 * Undefined when the tail cannot decide and the caller must read the conversation as `readConversation` does:
 * nothing to skip, another file (rotated), a shorter file (truncated) or a tail longer than the full read window.
 */
export async function readConversationSince(mark:TranscriptMark,now:{ino:number;size:number},images?:ImageStore):Promise<{items:Item[];userIds:string[]}|undefined> {
  if(!mark.size || mark.ino!==now.ino || mark.size>now.size || now.size-mark.size>MAX_READ_BYTES)return undefined
  // One byte early: the skipped first line is then empty or the end of a line begun before the mark, even when the mark
  // falls inside a multi-byte character. Lines split on 0x0a never cut a UTF-8 sequence.
  const {items,userIds}=await readItems(mark.path,mark.size-1,now.size,images)
  return {items,userIds:[...userIds]}
}
