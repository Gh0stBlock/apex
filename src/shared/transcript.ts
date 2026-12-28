// Turns the CLI's messages into conversation items. The same function reads the saved transcript
// (~/.claude/projects/<project>/<id>.jsonl) and the live stream-json output, which share their shape.

import type { Item, ItemPatch, MessageImage } from './types'
import {claudeTokens, maxTokens} from './tokenUsage'
import {RETRY_NOTICE} from './process'
import {visibleProjectPrompt} from './projects'
import {decodeFilePrompt} from './fileAttachments'
import {queuedCommandUserEntry} from './pendingMessages'
import {hideVaultPassword} from './passwordVault'
import {isTechnicalPrompt,missionEnd} from './userMessage'

const MAX_TEXT = 20000
const MAX_RESULT = 8000
const MAX_INPUT_STRING = 6000
const MAX_NOTICE = 600

let fallbackCounter = 0
const nextId = (prefix: string): string => `${prefix}-${Date.now().toString(36)}-${(fallbackCounter++).toString(36)}`

export function clip(s: string, max: number): string {
  if (s.length <= max) return s
  return s.slice(0, max) + `\n… (${s.length - max} caractères de plus)`
}

/** Clips what was sent to the agent, but never the line that says an agent wrote it. */
export function clipSent(s: string, max: number): string {
  const end = s.length > max ? missionEnd(s) : ''
  return end ? clip(s.slice(0, -end.length), max) + end : clip(s, max)
}

/** Clips long strings inside a tool input so a 2 MB Write does not travel to the window. */
export function clipValue(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return clip(v, MAX_INPUT_STRING)
  if (depth > 6 || v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => clipValue(x, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = clipValue(x, depth + 1)
  return out
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content)
  const parts: string[] = []
  for (const b of content) {
    if (!b || typeof b !== 'object') continue
    const block = b as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push('[image]')
    else if (typeof block.type === 'string') parts.push(`[${block.type}]`)
  }
  return parts.join('\n')
}

const TAG = (name: string, s: string): string | null => {
  const m = s.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))
  return m ? m[1].trim() : null
}

const IMAGE_NOTE=/^\[Image: (?:source: [^\n]+, )?original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+(?:\.\d+)? to map to original image\.\]$/
/** The scaling note Claude Code gives the model after it reads a large image: never something the user wrote. */
function isImageNote(p: ItemPatch): boolean {
  if (p.kind !== 'user') return false
  const message = p as Partial<Extract<Item, { kind: 'user' }>>
  return typeof message.text === 'string' && message.text.startsWith('[Image: ') && !message.images && !message.files?.length && IMAGE_NOTE.test(message.text)
}

/** Classifies one piece of user text. Returns null when it should not be shown. */
function userTextPatch(text: string, id: string): ItemPatch | null {
  const t = visibleProjectPrompt(text).trim()
  if (!t) return null
  if (t.startsWith('[Request interrupted by user')) return { id, kind: 'notice', tone: 'warn', text: 'Interrompu' }
  if (t.startsWith('<system-reminder>') || t.startsWith('<local-command-caveat>')) return null
  if (t.startsWith('<command-name>') || t.startsWith('<command-message>')) {
    const name = TAG('command-name', t) ?? `/${TAG('command-message', t) ?? ''}`
    const args = TAG('command-args', t)
    // This is the native receipt for the human's command, with the original SDK UUID.
    // Treating it as internal metadata loses both its turn boundary and delivery confirmation.
    return { id, kind: 'user', text: `${name}${args ? ' ' + args : ''}` }
  }
  if (t.startsWith('<local-command-stdout>') || t.startsWith('<local-command-stderr>')) {
    const out = TAG('local-command-stdout', t) ?? TAG('local-command-stderr', t) ?? ''
    return out ? { id, kind: 'notice', tone: 'info', text: clip(out, MAX_NOTICE) } : null
  }
  if (t.startsWith('<task-notification>')) {
    const summary = TAG('summary', t) ?? TAG('status', t) ?? 'tâche de fond'
    return { id, kind: 'notice', tone: 'info', text: `Tâche de fond : ${clip(summary, MAX_NOTICE)}` }
  }
  if (t.startsWith('<scheduled-task')) {
    const name = t.match(/name="([^"]+)"/)?.[1] ?? ''
    return { id, kind: 'notice', tone: 'info', text: `Tâche planifiée ${name}` }
  }
  if(t.startsWith('Base directory for this skill:'))return {id,kind:'notice',tone:'info',text:'Instructions du skill chargées.'}
  return { id, kind: 'user', text: clipSent(t, MAX_TEXT) }
}

function userPatches(e: Record<string, any>, image?: (block: unknown) => MessageImage | undefined,fallbackId?:string): ItemPatch[] {
  const msg = e.message
  if (!msg) return []
  const baseId: string = e.uuid ?? fallbackId ?? nextId('u')
  const content = msg.content
  if (e.isCompactSummary) {
    return [{ id: baseId, kind: 'notice', tone: 'info', text: 'Contexte compacté : la suite repart d’un résumé de la conversation.' }]
  }
  if (typeof content === 'string') {
    if (e.isMeta) return []
    const p = userTextPatch(content, baseId)
    const files=decodeFilePrompt(content).files
    return p ? [{...p,...(p.kind==='user' && files.length?{files}:{})}] : files.length?[{id:baseId,kind:'user',text:'',files}]:[]
  }
  if (!Array.isArray(content)) return []
  const out: ItemPatch[] = []
  const texts: string[] = []
  let images = 0
  const attachments: MessageImage[] = []
  for (const b of content) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
      out.push({ id: b.tool_use_id, result: clip(resultText(b.content), MAX_RESULT), isError: b.is_error === true, done: true })
    } else if (b.type === 'text' && typeof b.text === 'string') {
      texts.push(b.text)
    } else if (b.type === 'image') {
      images++
      if (attachments.length < 8) {
        const preview = image?.(b)
        if (preview) attachments.push(preview)
      }
    }
  }
  if (!e.isMeta && (texts.length || images)) {
    const joined = texts.join('\n\n')
    const files=decodeFilePrompt(joined).files
    const p = joined ? userTextPatch(joined, baseId) : null
    if (p && p.kind === 'user') out.push({ ...p, images: images || undefined, ...(attachments.length ? {attachments} : {}),...(files.length?{files}:{}) })
    else if (p) out.push(p)
    else if (images || files.length) out.push({ id: baseId, kind: 'user', text: '', images:images || undefined, ...(attachments.length ? {attachments} : {}),...(files.length?{files}:{}) })
  }
  return out
}

function assistantPatches(e: Record<string, any>,fallbackId?:string): ItemPatch[] {
  const msg = e.message
  if (!msg || !Array.isArray(msg.content)) return []
  const base: string = e.uuid ?? msg.id ?? fallbackId ?? nextId('a')
  const isError = Boolean(e.error || e.isApiErrorMessage || e.is_api_error_message || msg.model === '<synthetic>')
  const out: ItemPatch[] = []
  msg.content.forEach((b: Record<string, any>, i: number) => {
    if (!b || typeof b !== 'object') return
    const id = `${base}:${i}`
    switch (b.type) {
      case 'text':
        if (typeof b.text === 'string' && b.text.trim()) {
          out.push(isError ? { id, kind: 'notice', tone: 'error', text: clip(b.text, MAX_NOTICE) } : { id, kind: 'text', text: clip(b.text, MAX_TEXT),...(typeof msg.model==='string' && msg.model.length<=160?{model:msg.model}:{}),...(typeof msg.id==='string'?{messageId:msg.id}:{}), ...(msg.stop_reason === 'end_turn' ? {phase: 'final'} : msg.stop_reason === 'tool_use' ? {phase: 'progress'} : {}) })
        }
        break
      case 'thinking':
        if (typeof b.thinking === 'string' && b.thinking.trim()) out.push({ id, kind: 'thinking', text: clip(b.thinking, MAX_TEXT) })
        break
      case 'tool_use':
      case 'server_tool_use':
        if (typeof b.id === 'string') out.push({ id: b.id, kind: 'tool', name: String(b.name ?? 'outil'), input: hideVaultPassword(clipValue(b.input ?? {})), done: false })
        break
      case 'web_search_tool_result':
      case 'web_fetch_tool_result':
        if (typeof b.tool_use_id === 'string') out.push({ id: b.tool_use_id, result: 'Résultats reçus', done: true })
        break
      default:
        break
    }
  })
  const usage = !isError && typeof msg.id === 'string' ? claudeTokens(msg.usage,msg.model) : undefined
  if (usage) out.push({id: `usage:${msg.id}`, kind: 'usage', usage: {...usage, partial: true}})
  return out
}

function systemPatches(e: Record<string, any>,fallbackId?:string): ItemPatch[] {
  const id: string = e.uuid ?? fallbackId ?? nextId('s')
  switch (e.subtype) {
    case 'compact_boundary':
      return [{ id, kind: 'notice', tone: 'info', text: 'Contexte compacté' }]
    case 'informational':
    case 'model_refusal_fallback':
      return typeof e.content === 'string' ? [{ id, kind: 'notice', tone: 'info', text: clip(e.content, MAX_NOTICE) }] : []
    case 'api_error': {
      let detail = ''
      if (typeof e.error === 'string') detail = e.error
      else if (e.error && typeof e.error === 'object') detail = String(e.error.formatted ?? e.error.message ?? '')
      return [{ id, kind: 'notice', tone: 'warn', text: `${RETRY_NOTICE}${detail ? ' : ' + clip(detail, 200) : ''}` }]
    }
    default:
      return []
  }
}

/** One CLI message (transcript line or stream event) → item patches. Never throws. */
export function normalizeEntry(e: unknown, image?: (block: unknown) => MessageImage | undefined,fallbackId?:string): ItemPatch[] {
  if (!e || typeof e !== 'object') return []
  const entry = e as Record<string, any>
  if (entry.isSidechain) return []
  if (entry.parent_tool_use_id) return [] // a subagent's own messages
  try {
    if(entry.type==='attachment') {
      const queued=queuedCommandUserEntry(entry)
      return queued?normalizeEntry(queued,image,fallbackId):[]
    }
    switch (entry.type) {
      case 'assistant':
        return assistantPatches(entry,fallbackId)
      case 'user': {
        // The saved transcript marks the engine's own notes `isMeta`; the live stream marks the same ones `isSynthetic`.
        // Its notices (background task, compaction) stay visible.
        const patches=userPatches(entry,image,fallbackId).filter(patch=>!(entry.isSynthetic===true && patch.kind==='user')),timestamp=typeof entry.timestamp==='string'?Date.parse(entry.timestamp):undefined
        if(timestamp!==undefined && Number.isFinite(timestamp))for(const patch of patches)if(patch.kind==='user')patch.timestamp=timestamp
        return patches
      }
      case 'system':
        return systemPatches(entry,fallbackId)
      default:
        return []
    }
  } catch {
    return []
  }
}

/** Applies patches in place. `index` maps item id → position in `items`. */
export function applyPatches(items: Item[], index: Map<string, number>, patches: ItemPatch[]): void {
  for (let p of patches) {
    const at = index.get(p.id)
    if (at !== undefined) {
      const previous = items[at]
      if(previous.kind==='user' && previous.delivery==='sent' && p.delivery && p.delivery!=='sent')p={...p,delivery:'sent'}
      // Completed content is monotonic across live notifications and lagging history pages.
      if(previous.kind==='text' && (!p.kind || p.kind==='text')){
        if(previous.phase==='final'){p={...p,text:previous.text,phase:'final'}}
        else if(p.phase!=='final' && typeof p.text==='string' && p.text.length<previous.text.length)p={...p,text:previous.text}
      }
      if(previous.kind==='tool' && previous.done && p.done===false)p={...p,done:true,input:previous.input,result:previous.result,isError:previous.isError}
      items[at] = previous.kind === 'usage' && p.kind === 'usage' && p.usage && !p.wholeTurn
        ? {...previous, ...p, usage: maxTokens(previous.usage, p.usage as typeof previous.usage)} as Item
        : { ...previous, ...p } as Item
    } else if (p.kind) {
      // Timelines written before the live filter kept these notes as user messages.
      if (isImageNote(p)) continue
      index.set(p.id, items.length)
      items.push(p as unknown as Item)
    }
  }
}

export function buildIndex(items: Item[]): Map<string, number> {
  const m = new Map<string, number>()
  items.forEach((it, i) => m.set(it.id, i))
  return m
}

/** A short title from the first prompt, for conversations that have none. */
export function titleFromPrompt(text: string): string {
  const flat = text
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!flat) return 'Sans titre'
  return flat.length > 70 ? flat.slice(0, 68).trimEnd() + '…' : flat
}

/** True when a user text is a real prompt typed by a person (used for titles). */
export function isTypedPrompt(text: string): boolean {
  const t = text.trim()
  return t.length > 0 && !t.startsWith('<') && !t.startsWith('[Request interrupted') && !t.startsWith('Base directory for this skill:') && !isTechnicalPrompt(t)
}
