export type BrowserEditCommand='copy'|'cut'|'paste'|'pasteAndMatchStyle'
export interface ClipboardGesture {at:number;frame:string;origin:string}
export interface BrowserClipboardContext {active:boolean;frame:string;frameUrl:string;requestUrl?:string;requestOrigin?:string;gesture?:ClipboardGesture}
export function clipboardOrigin(value:string|undefined):string|undefined {
  try {
    const url=new URL(value ?? '')
    const loopback=url.hostname==='localhost' || url.hostname.endsWith('.localhost') || url.hostname==='127.0.0.1' || url.hostname==='[::1]'
    return !url.username && !url.password && (url.protocol==='https:' || url.protocol==='http:' && loopback)?url.origin:undefined
  }catch{return undefined}
}
/** Standard focused-page writes; clipboard reads additionally require recent native input in that frame. */
export function browserClipboardPermission(permission:string,context:BrowserClipboardContext,now=Date.now()):boolean {
  if(!context.active || !['clipboard-sanitized-write','clipboard-read'].includes(permission))return false
  const origin=clipboardOrigin(context.frameUrl),request=clipboardOrigin(context.requestUrl ?? context.requestOrigin)
  if(!origin || request!==origin || context.requestOrigin && clipboardOrigin(context.requestOrigin)!==origin)return false
  if(permission==='clipboard-sanitized-write')return true
  const gesture=context.gesture,age=gesture?now-gesture.at:-1
  return !!gesture && gesture.frame===context.frame && gesture.origin===origin && age>=0 && age<=5000
}
export function browserEditShortcut(input:{type:string;key:string;meta:boolean;control:boolean;alt:boolean;shift:boolean;isComposing?:boolean},platform:string):BrowserEditCommand|undefined {
  if(input.type!=='keyDown' || input.isComposing || input.alt || (platform==='darwin'?(!input.meta || input.control):(!input.control || input.meta)))return undefined
  const key=input.key.toLowerCase()
  if(key==='v')return input.shift?'pasteAndMatchStyle':'paste'
  if(!input.shift && key==='c')return 'copy'
  if(!input.shift && key==='x')return 'cut'
  return undefined
}
