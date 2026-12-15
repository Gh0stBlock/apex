import {describe,expect,it} from 'vitest'
import {ImageDrafts,imageMediaType,ImageDraftLimit,resizeTarget,splitDroppedFiles,type ImageFile,type LoadedImage} from '../src/renderer/src/imageDrafts'

const file=(name='photo.png',size=100):ImageFile=>({name,size,type:'image/png'})
const loaded:LoadedImage={url:'data:image/png;base64,YQ==',mediaType:'image/png',base64:'YQ=='}
function deferred(){let resolve!:(image:LoadedImage)=>void;let reject!:(error:Error)=>void;const promise=new Promise<LoadedImage>((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject}}
describe('Image attachment drafts',()=>{
  it('reserves a loading attachment immediately and keeps it on the original conversation when its read finishes',async()=>{
    const read=deferred(),drafts=new ImageDrafts<ImageFile>(()=>read.promise)
    const pending=drafts.add('first',[file()])
    expect(drafts.get('first')[0].status).toBe('loading');expect(drafts.get('second')).toEqual([])
    read.resolve(loaded);await pending
    expect(drafts.get('first')[0]).toMatchObject({status:'ready',name:'photo.png',image:loaded})
    expect(drafts.get('second')).toEqual([])
  })
  it('does not restore an attachment removed while FileReader is pending',async()=>{
    const read=deferred(),drafts=new ImageDrafts<ImageFile>(()=>read.promise)
    const pending=drafts.add('conversation',[file()]),id=drafts.get('conversation')[0].key
    drafts.remove('conversation',[id]);read.resolve(loaded);await pending
    expect(drafts.get('conversation')).toEqual([])
  })
  it('clears only the attachments actually submitted, preserving images added during an asynchronous send',async()=>{
    const drafts=new ImageDrafts<ImageFile>(async()=>loaded)
    await drafts.add('conversation',[file('sent.png')])
    const submitted=drafts.get('conversation').map(image=>image.key)
    await drafts.add('conversation',[file('next.png')])
    drafts.remove('conversation',submitted)
    expect(drafts.get('conversation')).toHaveLength(1);expect(drafts.get('conversation')[0].name).toBe('next.png')
  })
  it('keeps read errors and unsupported/oversized files visible instead of silently sending text alone',async()=>{
    const drafts=new ImageDrafts<ImageFile>(async()=>{throw Error('Unreadable')})
    await drafts.add('conversation',[file(),{name:'photo.heic',type:'image/heic',size:100},{name:'huge.gif',type:'image/gif',size:6*1024*1024},file('huge.png',41*1024*1024)])
    expect(drafts.get('conversation').map(item=>item.status==='error'?item.error:item.status)).toEqual(['read-failed','unsupported','too-large','too-large'])
  })
  it('enforces message limits across concurrent drops before either read completes',async()=>{
    const read=deferred(),drafts=new ImageDrafts<ImageFile>(()=>read.promise)
    const first=drafts.add('conversation',Array.from({length:8},()=>file()))
    await expect(drafts.add('conversation',[file()])).rejects.toBeInstanceOf(ImageDraftLimit)
    read.resolve(loaded);await first;expect(drafts.get('conversation')).toHaveLength(8)
    await expect(drafts.add('large',Array.from({length:5},()=>file('large.png',5*1024*1024)))).rejects.toMatchObject({code:'bytes'})
    expect(drafts.get('large')).toEqual([])
  })
  it('accepts supported filename extensions when Finder provides no MIME, without treating PDFs/HEIC as photos',()=>{
    expect(imageMediaType({name:'photo.JPG',type:'',size:100})).toBe('image/jpeg')
    expect(imageMediaType({name:'photo.webp',type:'application/octet-stream',size:100})).toBe('image/webp')
    expect(imageMediaType({name:'contract.pdf',type:'application/pdf',size:100})).toBeUndefined()
    expect(imageMediaType({name:'photo.heic',type:'image/heic',size:100})).toBeUndefined()
  })
  it('clears submitted attachments synchronously on begin and restores them cleanly if send fails',async()=>{
    const drafts=new ImageDrafts<ImageFile>(async()=>loaded)
    await drafts.add('thread',[file('first.png'),file('second.png')])
    const ids=drafts.get('thread').map(image=>image.key)
    const submission=drafts.begin('thread',ids)
    expect(drafts.get('thread')).toEqual([])
    await drafts.add('thread',[file('later.png')])
    drafts.finish(submission,false)
    expect(drafts.get('thread').map(image=>image.name)).toEqual(['first.png','second.png','later.png'])
    // Calling finish twice is idempotent and never duplicates restored attachments.
    drafts.finish(submission,false)
    expect(drafts.get('thread').map(image=>image.name)).toEqual(['first.png','second.png','later.png'])
    const accepted=drafts.begin('thread',ids)
    expect(drafts.get('thread').map(image=>image.name)).toEqual(['later.png'])
    drafts.finish(accepted,true)
    expect(drafts.get('thread').map(image=>image.name)).toEqual(['later.png'])
  })
  it('downsizes iPhone photos (24 and 48 megapixels) to a 2000 px edge and leaves small images and GIFs untouched',()=>{
    expect(resizeTarget(5712,4284,2_600_000,'image/jpeg')).toEqual({width:2000,height:1500})
    expect(resizeTarget(6048,8064,9_000_000,'image/jpeg')).toEqual({width:1500,height:2000})
    expect(resizeTarget(1800,1200,900_000,'image/png')).toBeUndefined()
    expect(resizeTarget(1800,1200,6*1024*1024,'image/png')).toEqual({width:1800,height:1200})
    expect(resizeTarget(5712,4284,2_600_000,'image/gif')).toBeUndefined()
  })
  it('keeps photos over 5 MB as images, counting their downsized size, so a batch of iPhone shots fits one message',async()=>{
    const photo=(name:string,size=8*1024*1024):ImageFile=>({name,size,type:'image/jpeg'})
    const split=splitDroppedFiles([],[photo('a.jpg'),photo('b.jpg'),photo('c.jpg'),photo('d.jpg'),photo('e.jpg'),photo('f.jpg'),photo('raw.jpg',41*1024*1024),{name:'big.gif',type:'image/gif',size:6*1024*1024}])
    expect(split.images.map(item=>item.name)).toEqual(['a.jpg','b.jpg','c.jpg','d.jpg','e.jpg','f.jpg'])
    expect(split.files.map(item=>item.name)).toEqual(['raw.jpg','big.gif'])
    const prepared:LoadedImage={url:'data:image/jpeg;base64,YWJj',mediaType:'image/jpeg',base64:'YWJj'}
    const drafts=new ImageDrafts<ImageFile>(async()=>prepared)
    await drafts.add('batch',split.images)
    expect(drafts.get('batch').map(item=>[item.status,item.size])).toEqual(Array.from({length:6},()=>['ready',3]))
  })
})
