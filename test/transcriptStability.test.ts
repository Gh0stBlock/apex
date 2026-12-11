import {mkdtempSync,writeFileSync,appendFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {expect,it} from 'vitest'
import {readConversation} from '../src/main/transcripts'

it('uses stable byte-position identities for native entries without UUIDs, including CRLF and Unicode',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'apex-stable-transcript-')),file=join(dir,'history.jsonl')
  try{
    const entries=[{type:'user',message:{content:'é🙂'}},{type:'system',subtype:'informational',content:'Network recovered'},{type:'assistant',message:{content:[{type:'text',text:'Identical'}]}},{type:'assistant',message:{content:[{type:'text',text:'Identical'}]}}]
    writeFileSync(file,entries.map(entry=>JSON.stringify(entry)).join('\r\n')+'\r\n')
    const first=await readConversation(file),second=await readConversation(file)
    expect(first.items.map(item=>item.id)).toEqual(second.items.map(item=>item.id));expect(new Set(first.items.map(item=>item.id)).size).toBe(4)
    appendFileSync(file,JSON.stringify({type:'user',uuid:'next',message:{content:'Next'}})+'\n')
    expect((await readConversation(file)).items.slice(0,4)).toEqual(first.items)
  }finally{rmSync(dir,{recursive:true,force:true})}
})
it('does not treat an incomplete trailing JSON record as a receipt, and accepts it after completion',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'apex-partial-transcript-')),file=join(dir,'history.jsonl')
  try{
    const line=JSON.stringify({type:'user',uuid:'receipt',message:{content:'Input'}})
    writeFileSync(file,line.slice(0,-2));expect((await readConversation(file)).userIds).toEqual([])
    appendFileSync(file,line.slice(-2)+'\n');expect((await readConversation(file)).userIds).toEqual(['receipt'])
    writeFileSync(file,'');expect((await readConversation(file)).items).toEqual([])
  }finally{rmSync(dir,{recursive:true,force:true})}
})
