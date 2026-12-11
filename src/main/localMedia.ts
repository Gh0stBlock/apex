import {randomBytes} from 'node:crypto'
import * as nodeFs from 'node:fs'
import {basename} from 'node:path'
import {Readable} from 'node:stream'
import {imageSize} from 'image-size'
import {localMediaType,type LocalMediaPreview} from '../shared/localMedia'
import {fileToReveal,openRegularFile} from './localFiles'
import {isSensitivePath} from './sensitivePaths'

// Opaque local URLs refer to physical files, including when this code runs inside Electron's ASAR.
const fs:typeof nodeFs=process.versions.electron?require('original-fs'):nodeFs
interface Entry {path:string;size:number;mtimeMs:number;dev:number;ino:number;preview:LocalMediaPreview}
export function mediaRange(header:string|null,size:number):{start:number;end:number;partial:boolean}|undefined {
  if(!header)return {start:0,end:size-1,partial:false}
  const match=/^bytes=(\d*)-(\d*)$/.exec(header)
  if(!match || (!match[1] && !match[2]))return undefined
  const first=match[1]?Number(match[1]):undefined,last=match[2]?Number(match[2]):undefined
  if((first!==undefined && !Number.isSafeInteger(first)) || (last!==undefined && !Number.isSafeInteger(last)))return undefined
  const start=first ?? Math.max(0,size-(last ?? 0)),end=first===undefined?size-1:Math.min(last ?? size-1,size-1)
  return start>=0 && start<size && end>=start?{start,end,partial:true}:undefined
}

/** Read-only local image/video registry. Video responses stream byte ranges, never whole base64 files. */
export class LocalMedia {
  private entries=new Map<string,Entry>()
  constructor(private protect:{files?:()=>string[];dirs?:()=>string[]}={}){}
  async prepare(value:unknown):Promise<LocalMediaPreview> {
    const path=await fs.promises.realpath(fileToReveal(value)),type=localMediaType(path)
    if(!type)throw Error('Ce fichier n’est pas une image ou vidéo prévisualisable.')
    if(isSensitivePath(path,this.protect.files?.() ?? [],{protectedDirs:this.protect.dirs?.() ?? []}))throw Error('Ce fichier privé ne peut pas être prévisualisé ici.')
    const file=await openRegularFile(path,fs.promises,fs.constants)
    try {
      const info=await file.stat(),max=type.kind==='image'?32*1024*1024:2*1024*1024*1024
      if(!info.isFile() || info.size<=0 || info.size>max)throw Error('Taille ou type de média non pris en charge.')
      for(const [token,entry] of this.entries)if(entry.path===path && entry.size===info.size && entry.mtimeMs===info.mtimeMs && entry.dev===info.dev && entry.ino===info.ino){this.entries.delete(token);this.entries.set(token,entry);return entry.preview}
      const header=Buffer.alloc(Math.min(info.size,type.kind==='image'?512*1024:32))
      await file.read(header,0,header.length,0)
      let width:number|undefined,height:number|undefined
      if(type.kind==='image') {
        const image=imageSize(header),expected=type.mediaType==='image/jpeg'?['jpg']:type.mediaType==='image/svg+xml'?['svg']:type.mediaType==='image/avif'?['avif','heif']:[type.mediaType.slice(6)]
        if(!expected.includes(image.type ?? '') || !image.width || !image.height || image.width>16000 || image.height>16000 || image.width*image.height>32000000)throw Error('Format ou dimensions d’image non pris en charge.')
        width=image.width;height=image.height
      } else {
        const valid=type.mediaType==='video/webm'?header.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3])):['ftyp','moov','mdat','wide'].includes(header.toString('ascii',4,8))
        if(!valid)throw Error('Le contenu du fichier ne correspond pas au format vidéo.')
      }
      const token=randomBytes(24).toString('hex'),preview:LocalMediaPreview={url:`apex-media://local/${token}`,name:basename(path),size:info.size,...type,...(width && height?{width,height}:{})}
      this.entries.set(token,{path,size:info.size,mtimeMs:info.mtimeMs,dev:info.dev,ino:info.ino,preview})
      while(this.entries.size>256)this.entries.delete(this.entries.keys().next().value!)
      return preview
    }finally{await file.close()}
  }
  async serve(request:Request):Promise<Response> {
    if(!['GET','HEAD'].includes(request.method))return new Response(null,{status:405,headers:{Allow:'GET, HEAD'}})
    const token=/^apex-media:\/\/local\/([a-f0-9]{48})$/.exec(request.url)?.[1],entry=token?this.entries.get(token):undefined
    if(!entry)return new Response(null,{status:404})
    let file:Awaited<ReturnType<typeof fs.promises.open>>|undefined
    try {
      file=await openRegularFile(entry.path,fs.promises,fs.constants)
      const info=await file.stat()
      if(!info.isFile() || info.size!==entry.size || info.mtimeMs!==entry.mtimeMs || info.dev!==entry.dev || info.ino!==entry.ino){this.entries.delete(token!);return new Response(null,{status:410})}
      const range=mediaRange(request.headers.get('Range'),entry.size)
      if(!range)return new Response(null,{status:416,headers:{'Content-Range':`bytes */${entry.size}`}})
      const headers:Record<string,string>={'Content-Type':entry.preview.mediaType,'Content-Length':String(range.end-range.start+1),'Accept-Ranges':'bytes','X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; sandbox"}
      if(range.partial)headers['Content-Range']=`bytes ${range.start}-${range.end}/${entry.size}`
      if(request.method==='HEAD')return new Response(null,{status:range.partial?206:200,headers})
      const stream=file.createReadStream({start:range.start,end:range.end,autoClose:true})
      file=undefined // The response stream now owns and closes this handle, including cancellation.
      return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>,{status:range.partial?206:200,headers})
    }catch{return new Response(null,{status:404})}
    finally{await file?.close()}
  }
  async imageBytes(value:string):Promise<Buffer> {
    const preview=await this.prepare(value)
    if(preview.kind!=='image')throw Error('Choisis une image à copier.')
    const response=await this.serve(new Request(preview.url))
    if(response.status!==200)throw Error('Cette image n’est plus disponible.')
    return Buffer.from(await response.arrayBuffer())
  }
}
