import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it} from 'vitest'
import {ConversationSearch} from '../src/main/conversationSearch'
import {searchItemMatches} from '../src/shared/conversationSearch'
import type {SessionSummary} from '../src/shared/types'
const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})
const summary=(id:string,archived=false)=>({id,accountId:'account',archived,provider:'claude'} as SessionSummary)
function fixture(entries:unknown[]){const dir=mkdtempSync(join(tmpdir(),'apex-full-text-'));dirs.push(dir);const path=join(dir,'conversation.jsonl');writeFileSync(path,entries.map(entry=>JSON.stringify(entry)).join('\n')+'\n');return path}
it('finds a visible reply by accent-insensitive words and excludes thinking, tools and sidechains',async()=>{
  const path=fixture([{type:'assistant',uuid:'answer',message:{content:[{type:'text',text:'La décision concerne les marchés Acme.'},{type:'thinking',thinking:'private-only'},{type:'tool_use',id:'tool',name:'Write',input:{content:'tool-only'}}]}},{type:'assistant',uuid:'side',isSidechain:true,message:{content:[{type:'text',text:'side-only'}]}}])
  const search=new ConversationSearch({summaries:()=>[summary('one')],source:()=>({files:[{path,format:'claude'}]})})
  const result=await search.search('MARCHES decision')
  expect(result.hits[0]).toMatchObject({sessionId:'one',itemId:'answer:0',kind:'text'});expect(result.hits[0].snippet).toContain('marchés')
  for(const query of ['private-only','tool-only','side-only'])expect((await search.search(query)).hits).toEqual([])
})
it('updates the file cache, applies journal patch replacements and respects archive scope',async()=>{
  const path=fixture([[{id:'u',kind:'user',text:'Old decision'}],[{id:'u',text:'New decision'}]])
  const search=new ConversationSearch({summaries:()=>[summary('one'),summary('archive',true)],source:()=>({files:[{path,format:'journal'}]})})
  expect((await search.search('old')).hits).toEqual([])
  expect((await search.search('new')).hits.map(hit=>hit.sessionId)).toEqual(['one'])
  expect((await search.search('new',{archived:true})).hits.map(hit=>hit.sessionId)).toEqual(['archive'])
  writeFileSync(path,JSON.stringify([{id:'u',kind:'user',text:'Replacement content'}])+'\n')
  expect((await search.search('replacement')).hits).toHaveLength(1);expect((await search.search('new')).hits).toEqual([])
})
it('indexes native Codex visible messages without requiring a process or importing its hidden context',async()=>{
  const path=fixture([{type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'Launch calendar ready'}]}},{type:'response_item',payload:{type:'message',role:'developer',content:[{type:'input_text',text:'hidden-instruction'}]}}])
  const search=new ConversationSearch({summaries:()=>[summary('codex')],source:()=>({files:[{path,format:'codex'}]})})
  const hit=(await search.search('calendar')).hits[0]
  expect(hit.snippet).toContain('Launch calendar');expect(searchItemMatches({id:'native-id',kind:'text',text:'Launch calendar ready'},hit)).toBe(true)
  expect((await search.search('hidden-instruction')).hits).toEqual([])
})
it('continues bounded pages, rejects mismatched cursors and cancels before indexing',async()=>{
  const summaries=Array.from({length:102},(_,i)=>summary(`c${i}`)),search=new ConversationSearch({summaries:()=>summaries,source:id=>({files:[],items:[{id,kind:'text',text:'Matching message'}]})})
  const first=await search.search('matching');expect(first.hits).toHaveLength(100);expect(first.cursor).toBeTruthy()
  const next=await search.search('matching',{cursor:first.cursor});expect(next.hits).toHaveLength(2);expect(next.cursor).toBeUndefined()
  await expect(search.search('different',{cursor:first.cursor})).rejects.toThrow('liste')
  const controller=new AbortController();controller.abort();await expect(search.search('matching',{},controller.signal)).rejects.toThrow('annulée')
})
