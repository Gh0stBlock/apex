// Turns a picked or dropped image into the attachment the composer sends. Large photos (an iPhone shot is
// 24 or 48 megapixels) are downsized to MAX_IMAGE_EDGE like the iPhone composer does, so they pass the main
// process limits (16 megapixels, 5 MB) and every provider receives the same light image.
import {imageMediaType,resizeTarget,RESIZED_MAX_BYTES,type LoadedImage} from './imageDrafts'

const MAX_BYTES=5*1024*1024

function dataUrl(blob:Blob):Promise<string> {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader()
    reader.onload=()=>resolve(String(reader.result))
    reader.onerror=()=>reject(new Error('Unreadable image'))
    reader.readAsDataURL(blob)
  })
}

async function loaded(blob:Blob,mediaType:string):Promise<LoadedImage> {
  const url=await dataUrl(blob),base64=url.slice(url.indexOf(',')+1)
  return {url:`data:${mediaType};base64,${base64}`,base64,mediaType}
}

/** Re-encodes with decreasing quality until the image fits RESIZED_MAX_BYTES; PNG falls back to lossy WebP (keeps transparency). */
async function encode(canvas:OffscreenCanvas,source:string):Promise<{blob:Blob;mediaType:string}> {
  if(source==='image/png') {
    const png=await canvas.convertToBlob({type:'image/png'})
    if(png.size<=RESIZED_MAX_BYTES)return {blob:png,mediaType:'image/png'}
  }
  const mediaType=source==='image/jpeg'?'image/jpeg':'image/webp'
  let quality=0.82,blob=await canvas.convertToBlob({type:mediaType,quality})
  while(blob.size>RESIZED_MAX_BYTES && quality>0.35) {quality-=0.15;blob=await canvas.convertToBlob({type:mediaType,quality})}
  // Chromium answers with PNG for a type it cannot encode: only keep a blob whose type is the one announced.
  if(blob.type!==mediaType)throw new Error(`Cannot encode ${mediaType}`)
  return {blob,mediaType}
}

export async function prepareImage(file:File):Promise<LoadedImage> {
  const mediaType=imageMediaType(file) || 'image/png'
  const original=()=>{if(file.size>MAX_BYTES)throw new Error('Image too large');return loaded(file,mediaType)}
  if(mediaType==='image/gif' || typeof createImageBitmap!=='function' || typeof OffscreenCanvas!=='function')return original()
  let bitmap:ImageBitmap
  try {bitmap=await createImageBitmap(file,{imageOrientation:'from-image'})}
  catch {return original()} // Not decodable here: the main process still validates the original bytes.
  try {
    const target=resizeTarget(bitmap.width,bitmap.height,file.size,mediaType)
    if(!target)return original()
    // Same limits as src/main/images.ts: an image they accept is still sent if downsizing fails here.
    const accepted=file.size<=MAX_BYTES && bitmap.width<=12000 && bitmap.height<=12000 && bitmap.width*bitmap.height<=16000000
    try {
      const resized=await createImageBitmap(bitmap,{resizeWidth:target.width,resizeHeight:target.height,resizeQuality:'high'})
      try {
        const canvas=new OffscreenCanvas(target.width,target.height),context=canvas.getContext('2d')
        if(!context)throw new Error('No 2D context')
        context.drawImage(resized,0,0)
        const output=await encode(canvas,mediaType)
        if(output.blob.size>MAX_BYTES)throw new Error('Image too large')
        return await loaded(output.blob,output.mediaType)
      } finally {resized.close()}
    } catch(error) {if(accepted)return original();throw error}
  } finally {bitmap.close()}
}
