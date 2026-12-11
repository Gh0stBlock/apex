import {createReadStream,lstatSync,readFileSync} from 'node:fs'
import {createInterface} from 'node:readline'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {expect,it} from 'vitest'
import {readConversation} from '../src/main/transcripts'
import {normalizeEntry} from '../src/shared/transcript'
import {confirmedMessageIds} from '../src/shared/pendingMessages'

// Exact local transcript, read only. No ImageStore/cache writes, native runtime startup or prompt dispatch.
it.skipIf(!process.env.APEX_RECEIPT_TRANSCRIPT || !process.env.APEX_RECEIPT_SOURCE_ID)('recognizes the real queued photo/text receipt without sending the message again',async()=>{
  const path=process.env.APEX_RECEIPT_TRANSCRIPT!,id=process.env.APEX_RECEIPT_SOURCE_ID!
  const input=createReadStream(path,{encoding:'utf8'}),lines=createInterface({input,crlfDelay:Infinity})
  let receipt:unknown
  try {
    for await(const line of lines) {
      let entry:any;try{entry=JSON.parse(line)}catch{continue}
      if(entry.type==='attachment' && entry.attachment?.type==='queued_command' && entry.attachment.source_uuid===id){receipt=entry;break}
    }
  }finally{lines.close();input.destroy()}
  expect(receipt).toBeDefined()
  const pending=normalizeEntry(receipt).find(patch=>patch.kind==='user')
  expect(pending).toMatchObject({id,kind:'user',images:1})
  let originalImageCacheMatched=false
  if(process.env.APEX_RECEIPT_IMAGE_CACHE) {
    const manifest=join(process.env.APEX_RECEIPT_IMAGE_CACHE,`message-${createHash('sha256').update(id).digest('hex')}.json`)
    const info=lstatSync(manifest)
    expect(info.isFile() && !info.isSymbolicLink() && info.size<=8192).toBe(true)
    const refs=JSON.parse(readFileSync(manifest,'utf8')) as {url:string}[]
    const blocks=(receipt as {attachment:{prompt:{type:string;source?:{type:string;data:string}}[]}}).attachment.prompt
    const received=blocks.filter(block=>block.type==='image' && block.source?.type==='base64').map(block=>`apex-image://local/${createHash('sha256').update(Buffer.from(block.source!.data,'base64')).digest('hex')}`)
    expect(refs.map(ref=>ref.url)).toEqual(received)
    originalImageCacheMatched=true
  }
  const read=await readConversation(path)
  expect(read.userIds).toContain(id)
  expect(read.items.filter(item=>item.id===id)).toHaveLength(1)
  expect(confirmedMessageIds(read.items,read.userIds,[{kind:'user',id,text:String(pending!.text),delivery:'unconfirmed',images:1}])).toEqual([id])
  console.log(JSON.stringify({sourceId:id,nativeReceipt:'queued_command',images:pending!.images,textCharacters:String(pending!.text).length,canonicalItems:read.items.filter(item=>item.id===id).length,confirmed:true,originalImageCacheMatched,readOnly:true}))
})
