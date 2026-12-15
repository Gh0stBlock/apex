import type { Item } from './types'
import {sumTokens, type TokenUsage} from './tokenUsage'
import {responseModels,type ResponseModelEvidence} from './responseModels'

export interface ConversationTurn { id: string; user?: Item; process: Item[]; messages: Item[]; active: boolean; completed?:boolean;usage?: TokenUsage;models?:ResponseModelEvidence }

/** Google applies a submitted message to the running conversation before its end-of-turn receipt. */
export function deferredUserTurn(item?: Item): boolean {
  return item?.kind === 'user' && item.provider !== 'antigravity' && (item.delivery === 'queued' || item.delivery === 'unconfirmed')
}

/** Native final phases take precedence. Old histories fall back to their last assistant message. */
export function conversationTurns(items: Item[], working: boolean): ConversationTurn[] {
  const blocks: {id: string; user?: Item; items: Item[]}[] = []
  const queued:typeof blocks=[]
  for (const item of items) {
    if(deferredUserTurn(item))queued.push({id:item.id,user:item,items:[]})
    else if (item.kind === 'user') {blocks.push(...queued.splice(0));blocks.push({id: item.id, user: item, items: []})}
    else {
      if(item.kind==='usage' && item.wholeTurn && item.id.startsWith('usage:turn:')){
        const owner=blocks.find(block=>block.id===item.id.slice('usage:turn:'.length)) ?? queued.find(block=>block.id===item.id.slice('usage:turn:'.length))
        if(owner)owner.items.push(item)
        else if(!blocks.length)blocks.push({id:`before-${item.id}`,items:[item]})
        else if(!blocks[0].user)blocks[0].items.push(item)
        continue
      }
      if (!blocks.length) blocks.push({id: `before-${item.id}`, items: []})
      blocks.at(-1)!.items.push(item)
    }
  }
  if (!blocks.length && working) blocks.push({id: 'current', items: []})
  const activeIndex=blocks.length-1
  return [...blocks,...queued].map((block, index) => {
    const active = working && index === activeIndex
    const texts = block.items.filter((item): item is Extract<Item, {kind: 'text'}> => item.kind === 'text')
    const finalIds = new Set(texts.filter((item) => item.phase === 'final').map((item) => item.id))
    if (!finalIds.size && !active) {
      const last = texts.filter((item) => item.phase !== 'progress').at(-1)
      if (last) {
        const message = last.messageId ?? last.id.replace(/:\d+$/, '')
        for (const item of texts) if (item.phase !== 'progress' && (item.messageId ?? item.id.replace(/:\d+$/, '')) === message) finalIds.add(item.id)
      }
    }
    const messages = block.items.filter((item) => finalIds.has(item.id) || (item.kind === 'notice' && (item.tone !== 'info' || !!item.fromConversation)))
    const visible = new Set(messages.map((item) => item.id))
    const wholeTurn = block.items.findLast((item): item is Extract<Item, {kind: 'usage'}> => item.kind === 'usage' && item.wholeTurn === true)
    const usage = wholeTurn?.usage ?? (block.user?.kind === 'user' && block.user.tokenUsage ? block.user.tokenUsage
      : sumTokens(block.items.flatMap((item) => item.kind === 'usage' ? [item.usage] : [])))
    return {id: block.id, user: block.user, process: block.items.filter((item) => !visible.has(item.id)), messages, active, completed:texts.some(item=>item.phase==='final'),usage,models:responseModels(block.items,usage,block.user?.kind==='user'?block.user.engineModel:undefined)}
  })
}

const sameItems=(a:readonly Item[],b:readonly Item[]):boolean=>a.length===b.length && a.every((item,index)=>item===b[index])
const sameByModel=(a?:TokenUsage['byModel'],b?:TokenUsage['byModel']):boolean=>{
  if(a===b)return true
  if(!a || !b)return false
  const keys=Object.keys(a)
  if(keys.length!==Object.keys(b).length)return false
  return keys.every(k=>{const x=a[k],y=b[k];return !!y && x.input===y.input && x.output===y.output && x.cacheRead===y.cacheRead && x.cacheWrite===y.cacheWrite && x.total===y.total})
}
const sameUsage=(a?:TokenUsage,b?:TokenUsage):boolean=>a===b || (!!a && !!b && a.input===b.input && a.output===b.output && a.cacheRead===b.cacheRead && a.cacheWrite===b.cacheWrite && a.total===b.total && a.partial===b.partial && a.includesSubagents===b.includesSubagents && sameByModel(a.byModel,b.byModel))
const sameModels=(a?:ResponseModelEvidence,b?:ResponseModelEvidence):boolean=>a===b || (!!a && !!b && a.scope===b.scope && a.models.length===b.models.length && a.models.every((m,i)=>m===b.models[i]))

/** Reuses unchanged turn objects across streamed updates so memoized Process/Item rows skip rerendering prior turns. */
export function stabilizeTurns(previous:readonly ConversationTurn[],next:ConversationTurn[]):ConversationTurn[] {
  if(!previous.length)return next
  const byId=new Map(previous.map(turn=>[turn.id,turn]))
  let reused=0
  const out=next.map(turn=>{
    const prev=byId.get(turn.id)
    if(prev && prev.user===turn.user && prev.active===turn.active && prev.completed===turn.completed && sameItems(prev.process,turn.process) && sameItems(prev.messages,turn.messages) && sameUsage(prev.usage,turn.usage) && sameModels(prev.models,turn.models)) {
      reused++
      return prev
    }
    return turn
  })
  return reused===previous.length && out.length===previous.length ? (previous as ConversationTurn[]) : out
}
