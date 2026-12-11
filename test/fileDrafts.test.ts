import {describe,expect,it} from 'vitest'
import {FileDrafts} from '../src/renderer/src/fileDrafts'
import {splitDroppedFiles,type ImageFile} from '../src/renderer/src/imageDrafts'
import type {MessageFile} from '../src/shared/fileAttachments'

const file:ImageFile={name:'report.pdf',size:100,type:'application/pdf'}
const metadata:MessageFile={id:'11111111-1111-4111-8111-111111111111',name:file.name,size:file.size,mediaType:file.type}
describe('General attachment drafts',()=>{
  it('retains imports in their original conversation and removes only sent IDs',async()=>{
    let finish!:(file:MessageFile)=>void
    const draft=new FileDrafts<ImageFile>(()=>new Promise(resolve=>{finish=resolve}))
    const pending=draft.add('first',[file])
    expect(draft.get('first')[0].status).toBe('loading');expect(draft.get('other')).toEqual([])
    finish(metadata);await pending
    expect(draft.get('first')[0]).toMatchObject({status:'ready',file:metadata})
    const ids=draft.get('first').map(file=>file.key);draft.remove('first',ids);expect(draft.get('first')).toEqual([])
  })
  it('does not restore a removed in-flight document, and keeps import failures visible',async()=>{
    let finish!:(file:MessageFile)=>void
    const draft=new FileDrafts<ImageFile>(()=>new Promise(resolve=>{finish=resolve}))
    const pending=draft.add('first',[file]);draft.remove('first',[draft.get('first')[0].key]);finish(metadata);await pending
    expect(draft.get('first')).toEqual([])
    const failed=new FileDrafts<ImageFile>(async()=>{throw Error('Copy denied')})
    await failed.add('first',[file]);expect(failed.get('first')[0]).toMatchObject({status:'error',error:'Copy denied'})
  })
  it('routes direct images within existing transport limits and retains documents, large/excess images as local files',()=>{
    const pictures=Array.from({length:10},(_,i)=>({name:`photo-${i}.png`,type:'image/png',size:1024}))
    const routed=splitDroppedFiles([], [...pictures,file,{name:'big.jpg',type:'image/jpeg',size:6*1024*1024}])
    expect(routed.images).toHaveLength(8)
    expect(routed.files.map(file=>file.name)).toEqual(['photo-8.png','photo-9.png','report.pdf','big.jpg'])
    const bytes=splitDroppedFiles([],Array.from({length:5},()=>({name:'photo.png',type:'image/png',size:5*1024*1024})))
    expect(bytes.images).toHaveLength(4);expect(bytes.files).toHaveLength(1)
  })
  it('reserves concurrent import slots and retains only later additions after a send',async()=>{
    let finish!:(file:MessageFile)=>void
    const pending=new Promise<MessageFile>(resolve=>{finish=resolve}),draft=new FileDrafts<ImageFile>(()=>pending)
    const first=draft.add('first',Array.from({length:20},()=>file))
    await expect(draft.add('first',[file])).rejects.toThrow('maximum')
    const sent=draft.get('first').map(item=>item.key)
    finish(metadata);await first
    draft.remove('first',[sent[0]])
    await draft.add('first',[{...file,name:'Later.pdf'}])
    draft.remove('first',sent)
    expect(draft.get('first')).toMatchObject([{name:'Later.pdf',status:'ready'}])
  })
})
