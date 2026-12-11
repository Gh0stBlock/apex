import {randomUUID} from 'node:crypto'
import {existsSync} from 'node:fs'
import {basename,extname,join} from 'node:path'
import type {DownloadItem,Session,WebContents} from 'electron'
import type {BrowserDownload,BrowserDownloadAction} from '../shared/browserControls'

interface Entry {conversationId:string;view:BrowserDownload;item?:DownloadItem;path?:string;remove:()=>void}
interface Deps {folder:()=>string;exists?:(path:string)=>boolean;owner:(contents:WebContents)=>string|undefined;changed:(id:string)=>void;open:(path:string)=>Promise<void>;reveal:(path:string)=>void
  /** False while the conversation must not receive files (an unattended Agent Chat auto-reply turn). */
  allowed?:(conversationId:string)=>boolean
  now?:()=>number}
/** Drive-by protection: per conversation, at most this many downloads in a sliding window, each below the size cap. */
export const DOWNLOAD_BURST=20,DOWNLOAD_WINDOW_MS=10*60_000,DOWNLOAD_MAX_BYTES=4*1024*1024*1024
/** A free path in `folder` for a download: the page's file name made safe, numbered like a browser when taken. */
export function downloadPath(folder:string,suggested:string,taken:(path:string)=>boolean):string {
  const name=basename(String(suggested ?? '').replace(/\\/g,'/')).replace(/[\u0000-\u001f:]/g,'_').replace(/^[.\s]+/,'').trim().slice(0,200) || 'download'
  const ext=extname(name),stem=name.slice(0,name.length-ext.length)
  for(let n=0;n<1000;n++){const path=join(folder,n?`${stem} (${n})${ext}`:name);if(!taken(path))return path}
  return join(folder,`${stem}-${Date.now()}${ext}`)
}

/** Observe native downloads in their originating conversation. Never open a file automatically. */
export class BrowserDownloads {
  private entries=new Map<string,Entry>()
  private sessions=new Map<Session,(event:Electron.Event,item:DownloadItem,contents:WebContents)=>void>()
  private reserved=new Set<string>()
  private started=new Map<string,number[]>()
  constructor(private deps:Deps){}
  /** Records one more download for this conversation, or false once its burst budget is spent. */
  private admit(conversationId:string):boolean {
    const now=(this.deps.now ?? Date.now)(),recent=(this.started.get(conversationId) ?? []).filter(at=>now-at<DOWNLOAD_WINDOW_MS)
    if(recent.length>=DOWNLOAD_BURST){this.started.set(conversationId,recent);return false}
    this.started.set(conversationId,[...recent,now]);return true
  }
  /** Save straight into the Downloads folder. Electron's default "Save as" panel waits for a person,
   *  and agents download unattended: a forgotten panel once hid a prompt that froze Apex for hours. */
  private place(item:DownloadItem):boolean {
    try {
      if(item.getSavePath())return true
      const exists=this.deps.exists ?? existsSync
      const path=downloadPath(this.deps.folder(),item.getFilename(),candidate=>this.reserved.has(candidate) || exists(candidate))
      this.reserved.add(path);item.once('done',()=>this.reserved.delete(path))
      item.setSavePath(path);return true
    }catch {try {item.cancel()}catch { /* Already gone. */ }return false}
  }
  register(session:Session):void {
    if(this.sessions.has(session))return
    const download=(event:Electron.Event,item:DownloadItem,contents:WebContents)=>{
      // Only a tab owned by a conversation may save files, never while it runs unattended, within its budget.
      const conversationId=contents?this.deps.owner(contents):undefined
      const size=(()=>{try{return item.getTotalBytes()}catch{return 0}})()
      if(!conversationId || this.deps.allowed?.(conversationId)===false || size>DOWNLOAD_MAX_BYTES || !this.admit(conversationId)) {
        try {event?.preventDefault?.()}catch { /* Electron event already settled. */ }
        try {item.cancel()}catch { /* Already gone. */ }
        return
      }
      if(!this.place(item))return
      const id=randomUUID(),entry:Entry={conversationId,view:{id,name:item.getFilename().slice(0,240),received:0,total:0,state:'progressing',paused:false},item,remove:()=>{}}
      const update=()=>{try {if(item.getReceivedBytes()>DOWNLOAD_MAX_BYTES){item.cancel();return}entry.view={...entry.view,received:item.getReceivedBytes(),total:item.getTotalBytes(),paused:item.isPaused(),state:item.getState()};this.deps.changed(conversationId)}catch { /* A completed item may already have been released by Chromium. */ }}
      const done=(_event:Electron.Event,state:'completed'|'cancelled'|'interrupted')=>{
        entry.path=state==='completed'?item.getSavePath():undefined
        entry.view={...entry.view,received:item.getReceivedBytes(),total:item.getTotalBytes(),state:state==='interrupted'?'failed':state,paused:false,...(state==='interrupted'?{error:'Download failed'}:{})}
        entry.item=undefined;entry.remove();this.trim();this.deps.changed(conversationId)
      }
      item.on('updated',update);item.once('done',done)
      entry.remove=()=>{item.removeListener('updated',update);item.removeListener('done',done)}
      this.entries.set(id,entry);this.trim();update()
    }
    session.on('will-download',download);this.sessions.set(session,download)
  }
  private trim():void {for(const [id,entry] of this.entries)if(this.entries.size>100 && !entry.item)this.entries.delete(id)}
  list(id:string):BrowserDownload[] {return [...this.entries.values()].filter(entry=>entry.conversationId===id).map(entry=>({...entry.view})).reverse()}
  async action(conversationId:string,id:string,action:BrowserDownloadAction):Promise<void> {
    const entry=this.entries.get(id)
    if(!entry || entry.conversationId!==conversationId)throw Error('Téléchargement introuvable.')
    if(action==='dismiss') {if(entry.item)throw Error('Annule le téléchargement avant de le masquer.');this.entries.delete(id)}
    else if(action==='cancel' && entry.item)entry.item.cancel()
    else if(action==='pause' && entry.item)entry.item.pause()
    else if(action==='resume' && entry.item && entry.item.canResume())entry.item.resume()
    else if((action==='open' || action==='reveal') && entry.view.state==='completed' && entry.path) {
      if(action==='open')await this.deps.open(entry.path);else this.deps.reveal(entry.path)
    }else throw Error('Cette action n’est plus disponible pour ce téléchargement.')
    if(entry.item)entry.view={...entry.view,paused:entry.item.isPaused(),state:entry.item.getState()}
    this.deps.changed(conversationId)
  }
  forget(id:string):void {for(const [key,entry] of this.entries)if(entry.conversationId===id){entry.item?.cancel();entry.remove();this.entries.delete(key)}}
  dispose():void {for(const [session,listener] of this.sessions)session.removeListener('will-download',listener);for(const entry of this.entries.values())entry.remove();this.sessions.clear();this.entries.clear()}
}
