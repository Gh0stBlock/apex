import {readFileSync,statSync} from 'node:fs'
import {browserUrl} from '../shared/browser'
import {writeJsonAtomic} from './atomicFile'
interface SavedTabs {urls:string[];active:number}
/** Private URL metadata only. Restore lazily when the user opens that conversation's browser. */
export class BrowserSessions {
  private saved=new Map<string,SavedTabs>()
  constructor(private path:string) {
    try {if(statSync(path).size>1024*1024)return;const raw=JSON.parse(readFileSync(path,'utf8'));for(const [id,value] of Object.entries(raw).slice(-100)){const tabs=value as SavedTabs;if(id.length>180 || !Array.isArray(tabs?.urls))continue;const urls=tabs.urls.slice(0,12).filter((url):url is string=>typeof url==='string' && url.length<=8192).flatMap(url=>{try{return [browserUrl(url)]}catch{return []}});this.saved.set(id,{urls,active:Math.max(0,Math.min(urls.length-1,Number.isSafeInteger(tabs.active)?tabs.active:0))})}}catch { /* No state yet or invalid cache: keep the native web profile intact. */ }
  }
  get(id:string):SavedTabs|undefined {return this.saved.get(id)}
  set(id:string,tabs:SavedTabs):void {
    this.saved.delete(id);if(tabs.urls.length)this.saved.set(id,tabs)
    while(this.saved.size>100)this.saved.delete(this.saved.keys().next().value!)
    while(this.saved.size>1 && JSON.stringify(Object.fromEntries(this.saved)).length>512*1024)this.saved.delete(this.saved.keys().next().value!)
    try {writeJsonAtomic(this.path,Object.fromEntries(this.saved),{mkdir:true})}catch { /* URL restoration is optional; never interrupt browsing on a cache write error. */ }
  }
}
