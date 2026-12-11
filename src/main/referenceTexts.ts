import {open,stat} from 'node:fs/promises'
import {completeLines} from './transcripts'
import {transcriptReferenceTexts} from '../shared/pullRequests'

/** Bounded local discovery. No model, native thread hydration or process startup. */
export async function referenceFileTexts(path:string):Promise<string[]> {
  try {
    const info=await stat(path)
    if(!info.isFile()) return []
    const file=await open(path,'r'),texts:string[]=[]
    try {
      const head=Math.min(info.size,64*1024)
      const ranges=[[0,head],...(info.size>head?[[Math.max(head,info.size-256*1024),Math.min(info.size-head,256*1024)]]:[])]
      for(const [start,length] of ranges) {
        const buffer=Buffer.alloc(length),{bytesRead}=await file.read(buffer,0,length,start)
        for(const line of completeLines(buffer.subarray(0,bytesRead).toString('utf8'),start===0 || start===head,start+bytesRead>=info.size)) {
          try {texts.push(...transcriptReferenceTexts(JSON.parse(line)))} catch { /* A partial native write is not a reference. */ }
        }
      }
    }finally {await file.close()}
    return texts
  }catch {return []}
}
