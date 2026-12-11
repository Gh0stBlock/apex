import {appendFileSync,mkdtempSync,statSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {describe,expect,it} from 'vitest'
import {normalizeEntry,applyPatches,buildIndex} from '../src/shared/transcript'
import {confirmedMessageIds,queuedCommandUserEntry} from '../src/shared/pendingMessages'
import {conversationSearchTexts} from '../src/shared/orchestration'
import {readConversation,readConversationSince} from '../src/main/transcripts'
import {ImageStore} from '../src/main/images'
import type {Item} from '../src/shared/types'

const source='11111111-1111-4111-8111-111111111111'
const receipt=(prompt:unknown,patch:Record<string,unknown>={})=>({type:'attachment',uuid:'envelope',timestamp:'2026-10-19T21:24:17.349Z',attachment:{type:'queued_command',commandMode:'prompt',source_uuid:source,prompt,...patch}})
const image={mediaType:'image/png',base64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO98AAAAASUVORK5CYII='}
const block={type:'image',source:{type:'base64',media_type:image.mediaType,data:image.base64}}

describe('Native queued-command receipts',()=>{
  it('normalizes a queued prompt as its original user id, not its attachment envelope',()=>{
    expect(normalizeEntry(receipt('User follow-up'))).toMatchObject([{kind:'user',id:source,text:'User follow-up',timestamp:Date.parse('2026-10-19T21:24:17.349Z')}])
    expect(conversationSearchTexts(receipt('User follow-up'))).toEqual(['User follow-up'])
  })
  it('confirms the exact original image/text message and retains previews without exposing image bytes',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-queued-receipt-')),images=new ImageStore(dir),file=join(dir,'history.jsonl')
    const refs=images.forMessage(source,[image])
    const pending:Extract<Item,{kind:'user'}>={kind:'user',id:source,text:'Photo and quoted message',timestamp:Date.parse('2026-10-19T21:24:17.000Z'),delivery:'unconfirmed',images:1,attachments:refs}
    writeFileSync(file,JSON.stringify(receipt([block,{type:'text',text:pending.text}]))+'\n')
    const read=await readConversation(file,images)
    expect(read.userIds).toContain(source)
    expect(read.items).toMatchObject([{kind:'user',id:source,text:pending.text,images:1,attachments:refs}])
    expect(confirmedMessageIds(read.items,read.userIds,[pending])).toEqual([source])
    expect(JSON.stringify(read.items)).not.toContain(image.base64)
  })
  it('does not duplicate a user message if the ordinary echo and queued envelope are both present',()=>{
    const items:Item[]=[],index=buildIndex(items)
    applyPatches(items,index,normalizeEntry(receipt('Follow-up')))
    applyPatches(items,index,normalizeEntry({type:'user',uuid:source,message:{content:'Follow-up'}}))
    expect(items).toHaveLength(1);expect(items[0].id).toBe(source)
  })
  it('does not confirm an enqueue, tool metadata, sidechain or non-prompt command',()=>{
    expect(normalizeEntry({type:'queue-operation',operation:'enqueue',uuid:source,content:'Not consumed yet'})).toEqual([])
    expect(normalizeEntry(receipt('Not a human turn',{type:'environment'}))).toEqual([])
    expect(normalizeEntry(receipt('Shell command',{commandMode:'bash'}))).toEqual([])
    expect(normalizeEntry({...receipt('Subagent'),parent_tool_use_id:'sub'})).toEqual([])
    expect(normalizeEntry({...receipt('Meta'),isMeta:true})).toEqual([])
    expect(queuedCommandUserEntry(receipt(undefined))).toBeUndefined()
  })
  it('reads only the entries written after a transcript mark and defers to the full read when the mark cannot decide',async()=>{
    const file=join(mkdtempSync(join(tmpdir(),'apex-receipt-tail-')),'history.jsonl'),before='11111111-1111-4111-8111-000000000001',after='11111111-1111-4111-8111-000000000002'
    const line=(uuid:string,text:string)=>JSON.stringify({type:'user',uuid,timestamp:'2026-12-10T00:00:00.000Z',message:{content:text}})+'\n'
    writeFileSync(file,line(before,'Before é'));const boundary=statSync(file).size
    appendFileSync(file,line(after,'Right at the mark'))
    const now=()=>{const info=statSync(file);return {ino:info.ino,size:info.size}},mark=(size:number)=>({path:file,ino:now().ino,size})
    // On a line boundary the line starting there is kept; inside a line (here inside "é") only that line is skipped.
    expect((await readConversationSince(mark(boundary),now()))?.userIds).toEqual([after])
    expect((await readConversationSince(mark(Buffer.from(line(before,'Before é')).indexOf(Buffer.from('é'))+1),now()))?.userIds).toEqual([after])
    expect((await readConversationSince(mark(boundary),now()))?.items).toEqual((await readConversation(file)).items.slice(1))
    expect((await readConversationSince(mark(now().size),now()))?.items).toEqual([])
    // Cannot decide: nothing to skip, truncated, rotated, or a tail beyond the full read window.
    expect(await readConversationSince(mark(0),now())).toBeUndefined()
    expect(await readConversationSince(mark(now().size+1),now())).toBeUndefined()
    expect(await readConversationSince({...mark(boundary),ino:now().ino+1},now())).toBeUndefined()
    expect(await readConversationSince(mark(1),{...now(),size:41*1024*1024})).toBeUndefined()
  })
})
