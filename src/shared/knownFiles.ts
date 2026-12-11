import type {Item} from './types'
import {localMediaType} from './localMedia'

/**
 * Absolute media paths actually mentioned in this conversation (tool inputs, tool results and
 * messages), most recent last. A reply that names only `capture.png` can then point at the file the
 * agent really produced, instead of guessing that it lives in the conversation's working folder.
 */
export type KnownFiles=ReadonlyMap<string,readonly string[]>
const PATH=/(?:~\/|\/(?:Users|private|var|tmp|Volumes|Applications|Library|System|opt|usr|etc|home|mnt)\/)[^\s<>"'`|;&*?]+/g
const MAX_ITEMS=600,MAX_TEXT=40000,MAX_PATHS=2000

function strings(value:unknown,out:string[],depth=0):void {
  if(out.length>200 || depth>6)return
  if(typeof value==='string'){out.push(value.slice(0,MAX_TEXT));return}
  if(Array.isArray(value)){for(const entry of value.slice(0,100))strings(entry,out,depth+1);return}
  if(value && typeof value==='object')for(const entry of Object.values(value).slice(0,100))strings(entry,out,depth+1)
}

/** Media paths in order of appearance; duplicates keep their latest position. */
export function knownMediaPaths(items:readonly Item[]):string[] {
  const seen=new Map<string,number>();let order=0
  for(const item of items.slice(-MAX_ITEMS)) {
    const texts:string[]=[]
    if(item.kind==='tool'){strings(item.input,texts);if(typeof item.result==='string')texts.push(item.result.slice(0,MAX_TEXT))}
    else if(item.kind==='text' || item.kind==='user' || item.kind==='thinking')texts.push(item.text.slice(0,MAX_TEXT))
    for(const text of texts)for(const match of text.matchAll(PATH)) {
      const path=match[0].replace(/[.,;:!)\]}]+$/,'').replace(/\/{2,}/g,'/')
      if(!localMediaType(path) || path.includes('/../') || path.endsWith('/'))continue
      seen.delete(path);seen.set(path,order++)
      if(seen.size>MAX_PATHS)seen.delete(seen.keys().next().value!)
    }
  }
  return [...seen.keys()]
}

/** Index by file name; each list keeps the most recent mention last. */
export function knownFileIndex(paths:readonly string[]):KnownFiles {
  const index=new Map<string,string[]>()
  for(const path of paths){const name=path.split('/').at(-1)!;const list=index.get(name) ?? [];list.push(path);index.set(name,list)}
  return index
}

/**
 * Resolve a bare or relative media reference (`shot.png`, `img/shot.png`) to the most recently
 * mentioned absolute path ending with it. Absolute, home, URL and parent-relative values never match.
 */
export function knownMediaTarget(value:unknown,known:KnownFiles|undefined):string|undefined {
  if(!known?.size || typeof value!=='string')return undefined
  const relative=value.trim().replace(/^\.\//,'')
  if(!relative || relative.startsWith('/') || relative.startsWith('~') || relative.startsWith('../') || /^[a-z][a-z0-9+.-]*:/i.test(relative) || /\s/.test(relative) || !localMediaType(relative))return undefined
  const candidates=(known.get(relative.split('/').at(-1)!) ?? []).filter(path=>path.endsWith('/'+relative))
  return candidates.at(-1)
}
