export type BrowserShortcut='address'|'find'|'conversations'|'new'|'close'|'reload'|'back'|'forward'|'previous'|'next'|'zoomIn'|'zoomOut'|'zoomReset'|'stop'
export interface BrowserKey {type:string;key:string;meta:boolean;control:boolean;alt:boolean;shift:boolean;isComposing?:boolean}
/** Native page and host-toolbar shortcuts share one mapping, without stealing ordinary editing. */
export function browserShortcut(input:BrowserKey,platform:string):BrowserShortcut|undefined {
  if(input.type!=='keyDown' || input.isComposing)return
  const key=input.key.toLowerCase(),primary=platform==='darwin'?input.meta && !input.control:input.control && !input.meta
  if(key==='escape' && !input.meta && !input.control && !input.alt && !input.shift)return 'stop'
  if(key==='tab' && input.control && !input.meta && !input.alt)return input.shift?'previous':'next'
  if(!primary || input.alt)return
  if(!input.shift) {
    const command:Record<string,BrowserShortcut>={l:'address',f:'find',k:'conversations',t:'new',w:'close',r:'reload','[':'back',']':'forward','0':'zoomReset','-':'zoomOut'}
    if(command[key])return command[key]
  }
  if(key==='+' || key==='=')return 'zoomIn'
  if(input.shift && (key==='[' || key==='{'))return 'previous'
  if(input.shift && (key===']' || key==='}'))return 'next'
  return
}
export interface BrowserFind {query:string;matches:number;active:number;searching:boolean}
export interface BrowserDownload {id:string;name:string;received:number;total:number;state:'progressing'|'interrupted'|'completed'|'cancelled'|'failed';paused:boolean;error?:string}
export type BrowserDownloadAction='cancel'|'pause'|'resume'|'open'|'reveal'|'dismiss'
