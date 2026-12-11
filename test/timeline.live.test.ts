// Opt-in targeted read-only diagnosis. No model call, auth read, application launch or live write.
import {createHash} from 'node:crypto'
import {readFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {expect,it} from 'vitest'
import {normalizeEntry,applyPatches,buildIndex} from '../src/shared/transcript'
import {conversationTurns} from '../src/shared/process'
import type {Item} from '../src/shared/types'

it.skipIf(process.env.APEX_INSPECT_TIMELINE!=='1')('inspects only the reported Holding conversation structure without altering its data',()=>{
  const dir=join(process.env.HOME!,'Library/Application Support/Apex'),state=JSON.parse(readFileSync(join(dir,'state.json'),'utf8')),index=JSON.parse(readFileSync(join(dir,'transcript-index.json'),'utf8'))
  const candidates=(Object.entries(state.sessions) as [string,any][]).flatMap(([id,rec])=>{const native=index.find((row:any)=>row.id===(rec.claudeSessionId ?? id)),title=rec.title ?? rec.autoTitle ?? native?.customTitle ?? native?.aiTitle;return typeof title==='string' && /vérification du taux holding hype/i.test(title)?[{id,rec,native,title}]:[]})
  expect(candidates).toHaveLength(1)
  for(const {id,rec,native,title} of candidates){
    expect(native?.path).toBeTruthy()
    const rows=readFileSync(native.path,'utf8').split('\n').flatMap((line,position)=>{try{return[{position,entry:JSON.parse(line)}]}catch{return[]}}),items:Item[]=[],positions=new Map<string,number>()
    const evidence=rows.filter(({entry:e})=>e.type==='queue-operation' || normalizeEntry(e).some(p=>p.kind==='notice' && typeof p.text==='string' && p.text==='Instructions du skill chargées.')).slice(-10).map(({position,entry:e})=>({position,keys:Object.keys(e),uuid:e.uuid,timestamp:e.timestamp,operation:e.operation,queueKeys:e.type==='queue-operation'?Object.fromEntries(Object.entries(e).map(([key,value])=>[key,typeof value==='object' && value?Object.keys(value):typeof value])):undefined,queueContentReported:e.content==='/ship puis merge',prefix:typeof e.message?.content==='string' && e.message.content.startsWith('Base directory for this skill:')?e.message.content.split('\n')[0]:undefined,args:typeof e.message?.content==='string'?e.message.content.match(/(?:^|\n)ARGUMENTS:\s*([^\n]*)/)?.[1]:undefined}))
    if(process.env.APEX_TIMELINE_CONTRACT==='1'){
      const humanRows=rows.filter(({entry:e})=>e.type==='user' && (typeof e.message?.content==='string' || e.message?.content?.some((b:any)=>b.type==='text'))).slice(-18).map(({position,entry:e})=>{const text=typeof e.message.content==='string'?e.message.content:e.message.content.filter((b:any)=>b.type==='text').map((b:any)=>b.text).join('\n');return{position,uuid:e.uuid,isMeta:e.isMeta,isCompactSummary:e.isCompactSummary,timestamp:e.timestamp,reported:text==='/ship puis merge',containsReported:text.includes('/ship puis merge'),prefixType:text.startsWith('Base directory for this skill:')?'skill':text.match(/^<([\w-]+)/)?.[1],skillHeader:text.startsWith('Base directory for this skill:')?text.split('\n')[0]:undefined,args:text.match(/(?:^|\n)ARGUMENTS:\s*([^\n]*)/)?.[1],patches:normalizeEntry(e).map(p=>({id:p.id,kind:p.kind,notice:p.kind==='notice' && typeof p.text==='string'?p.text.slice(0,100):undefined}))}})
      console.log(JSON.stringify({readOnly:true,id,evidence:evidence.filter(row=>row.queueContentReported),humanRows,usagePromptIds:Object.keys(rec.tokenUsageByPrompt ?? {}).slice(-8)},null,2));return
    }
    for(const {entry} of rows)applyPatches(items,positions,normalizeEntry(entry))
    const visibleTail=items.slice(-45).filter(item=>item.kind==='user' || (item.kind==='text' && item.phase==='final')).map(item=>({id:item.id,kind:item.kind,...(item.kind==='user'?{timestamp:item.timestamp,text:item.text==='/ship puis merge' || item.text==='?'?item.text:'[other prompt]',delivery:item.delivery}:item.kind==='text'?{messageId:item.messageId,phase:item.phase,mentions384:item.text.includes('/384'),length:item.text.length}:{} )}))
    const journal=join(dir,'conversations',createHash('sha256').update(id).digest('hex')+'.jsonl'),journalItems:Item[]=[]
    if(existsSync(journal)){const idx=buildIndex(journalItems);for(const line of readFileSync(journal,'utf8').split('\n'))try{applyPatches(journalItems,idx,JSON.parse(line))}catch{}}
    const command=items.find(item=>item.kind==='user' && item.text==='/ship puis merge')
    expect(command).toBeDefined()
    const turns=conversationTurns(items,false),commandTurn=turns.find(turn=>turn.user?.id===command?.id)
    expect(commandTurn?.messages.some(item=>item.kind==='text' && item.text.includes('/384'))).toBe(true)
    console.log(JSON.stringify({readOnly:true,id,title,nativeEntryCount:rows.length,items:items.length,reportedCommand:{id:command?.id,kind:command?.kind,realReceipt:true,replies:commandTurn?.messages.map(item=>item.id)},visibleTail,journalExists:existsSync(journal),lastTurns:turns.slice(-3).map(turn=>({id:turn.id,process:turn.process.length,messages:turn.messages.map(item=>item.id)}))},null,2))
  }
})
