import type {ImageAttachment} from '../../shared/types'
import {AttachmentDrafts} from './attachmentDrafts'

export interface ImageFile {name:string;size:number;type:string}
export interface LoadedImage extends ImageAttachment {url:string}
export type ImageDraftError='unsupported'|'too-large'|'read-failed'
type DraftImage={key:string;name:string;size:number} & ({status:'loading'}|{status:'error';error:ImageDraftError}|{status:'ready';image:LoadedImage})
const MAX_BYTES=5*1024*1024,MAX_TOTAL=20*1024*1024
/** Longest edge sent to a model, matching the iPhone composer. Every provider downsizes larger images anyway. */
export const MAX_IMAGE_EDGE=2000
/** A downsized photo is re-encoded under this size, so eight of them always fit the 20 MB message cap. */
export const RESIZED_MAX_BYTES=2.5*1024*1024
const MAX_SOURCE_BYTES=40*1024*1024
/** Largest file accepted as a photo: GIFs are sent as-is (animation), other formats are downsized first. */
export function imageSourceLimit(file:ImageFile):number {return imageMediaType(file)==='image/gif'?MAX_BYTES:MAX_SOURCE_BYTES}
/** Bytes a draft is expected to add to the message before it is read: a file over 5 MB is always downsized. */
function draftBytes(file:ImageFile):number {return file.size>MAX_BYTES && imageMediaType(file)!=='image/gif'?RESIZED_MAX_BYTES:file.size}
/** Target size for a decoded image, or undefined when its original bytes can be sent unchanged. */
export function resizeTarget(width:number,height:number,bytes:number,mediaType:string):{width:number;height:number}|undefined {
  if(mediaType==='image/gif' || !(width>0) || !(height>0))return undefined
  const edge=Math.max(width,height)
  if(edge<=MAX_IMAGE_EDGE && bytes<=MAX_BYTES)return undefined
  const scale=Math.min(1,MAX_IMAGE_EDGE/edge)
  return {width:Math.max(1,Math.round(width*scale)),height:Math.max(1,Math.round(height*scale))}
}
export function imageMediaType(file:ImageFile):string|undefined {
  const type=file.type.toLowerCase()
  if(['image/png','image/jpeg','image/gif','image/webp'].includes(type))return type
  if(type && type!=='application/octet-stream')return undefined
  const extension=file.name.split('.').at(-1)?.toLowerCase()
  return extension?({png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp'} as Record<string,string>)[extension]:undefined
}
export class ImageDraftLimit extends Error {constructor(readonly code:'count'|'bytes'){super(code)}}
export function splitDroppedFiles<F extends ImageFile>(current:readonly DraftImage[],files:readonly F[]):{images:F[];files:F[]} {
  let count=current.length,bytes=current.reduce((sum,item)=>sum+(item.status==='error'?0:item.size),0)
  const result:{images:F[];files:F[]}={images:[],files:[]}
  for(const file of files) {
    if(imageMediaType(file) && file.size<=imageSourceLimit(file) && count<8 && bytes+draftBytes(file)<=MAX_TOTAL){result.images.push(file);count++;bytes+=draftBytes(file)}
    else result.files.push(file)
  }
  return result
}

/** Window-lifetime drafts, scoped to their original conversation, including in-flight file reads. */
export class ImageDrafts<F extends ImageFile> extends AttachmentDrafts<DraftImage> {
  constructor(private read:(file:F)=>Promise<LoadedImage>) {super()}
  fail(key:string,id:string):void {this.set(key,this.get(key).map(item=>item.key===id?{key:item.key,name:item.name,size:item.size,status:'error',error:'read-failed'}:item))}
  async add(key:string,files:readonly F[]):Promise<void> {
    const current=this.get(key)
    if(current.length+files.length>8)throw new ImageDraftLimit('count')
    const newBytes=files.reduce((sum,file)=>sum+(file.size<=imageSourceLimit(file) && imageMediaType(file)?draftBytes(file):0),0)
    if(current.reduce((sum,item)=>sum+(item.status==='error'?0:item.size),0)+newBytes>MAX_TOTAL)throw new ImageDraftLimit('bytes')
    const additions:DraftImage[]=files.map(file=>({key:crypto.randomUUID(),name:file.name || 'Image',size:draftBytes(file),...(!imageMediaType(file)?{status:'error' as const,error:'unsupported' as const}:file.size>imageSourceLimit(file)?{status:'error' as const,error:'too-large' as const}:{status:'loading' as const})}))
    // Reserve slots before the first await: concurrent drops cannot bypass limits or send half a batch.
    this.set(key,[...current,...additions])
    await Promise.all(additions.map(async(item,index)=>{
      if(item.status!=='loading')return
      // A ready draft counts its prepared bytes, so a downsized photo frees room for the next drop.
      try {const image=await this.read(files[index]);this.replaceLoading(key,item.key,{...item,size:Math.floor(image.base64.length*3/4),status:'ready',image})}
      catch {this.replaceLoading(key,item.key,{...item,status:'error',error:'read-failed'})}
    }))
  }
}
