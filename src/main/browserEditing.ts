import {Menu,type BrowserWindow,type MenuItemConstructorOptions,type WebContents,type WebFrameMain} from 'electron'
import {browserClipboardPermission,browserEditShortcut,clipboardOrigin,type BrowserEditCommand,type ClipboardGesture} from '../shared/browserClipboard'
import {browserUrl} from '../shared/browser'

interface Editor {contents:WebContents;window:()=>BrowserWindow|null;visible:()=>boolean;gesture?:ClipboardGesture;generation:number;remove:()=>void;agentDepth:number;agentUntil:number}
/** Input events can arrive a little after the agent's dispatch resolves: keep treating them as the agent's. */
const AGENT_GRACE_MS=1500
/** Browser-scoped editing only. Clipboard contents stay with Chromium/native editing commands. */
export class BrowserEditing {
  private editors=new Map<number,Editor>()
  private sessions=new WeakSet<WebContents['session']>()
  constructor(private language:()=> 'fr'|'en'=()=> 'fr',private links?:{open:(contents:WebContents,url:string,external:boolean)=>void;copy:(contents:WebContents,url:string)=>void}){}
  private available(editor:Editor,focused=false):boolean {
    const window=editor.window()
    return !editor.contents.isDestroyed() && !!window && !window.isDestroyed() && window.isVisible() && window.isFocused() && editor.visible() && (!focused || editor.contents.isFocused())
  }
  private frame(editor:Editor):WebFrameMain|undefined {
    const frame=editor.contents.focusedFrame
    return frame && !frame.isDestroyed() && !frame.detached?frame:undefined
  }
  /** Agent-driven input or script on this tab, now or within the grace period. */
  private agentActive(editor:Editor):boolean {return editor.agentDepth>0 || Date.now()<editor.agentUntil}
  /**
   * Marks agent-driven CDP input and scripts on a tab until the returned function runs. Synthetic agent clicks
   * and keys never count as the person's gesture: no clipboard read or write is granted meanwhile.
   */
  agent(contents:WebContents):()=>void {
    const editor=this.editors.get(contents.id)
    if(!editor)return ()=>{}
    editor.agentDepth++;editor.gesture=undefined
    let ended=false
    return ()=>{if(ended)return;ended=true;editor.agentDepth=Math.max(0,editor.agentDepth-1);editor.agentUntil=Date.now()+AGENT_GRACE_MS;editor.gesture=undefined}
  }
  private remember(editor:Editor):void {
    if(this.agentActive(editor))return
    const frame=this.frame(editor),origin=frame?clipboardOrigin(frame.url):undefined
    if(this.available(editor,true) && frame && origin)editor.gesture={at:Date.now(),frame:frame.frameToken,origin}
  }
  private permission(contents:WebContents|null,permission:string,url:string|undefined,origin?:string,isMainFrame?:boolean):boolean {
    const editor=contents?this.editors.get(contents.id):undefined
    if(!editor || !this.available(editor,true) || this.agentActive(editor))return false
    const frame=this.frame(editor)
    if(!frame || typeof isMainFrame==='boolean' && isMainFrame!==(frame.frameToken===editor.contents.mainFrame.frameToken))return false
    return browserClipboardPermission(permission,{active:true,frame:frame.frameToken,frameUrl:frame.url,requestUrl:url,requestOrigin:origin,gesture:editor.gesture})
  }
  register(contents:WebContents,window:()=>BrowserWindow|null,visible:()=>boolean):void {
    const id=contents.id
    const editor:Editor={contents,window,visible,generation:0,remove:()=>{},agentDepth:0,agentUntil:0}
    this.editors.set(id,editor)
    // All tabs share a session. Resolve the requesting contents rather than capturing the newest tab.
    if(!this.sessions.has(contents.session)) {
      contents.session.setPermissionCheckHandler((wc,permission,origin,details)=>this.permission(wc,permission,details.requestingUrl,origin,details.isMainFrame))
      contents.session.setPermissionRequestHandler((wc,permission,callback,details)=>callback(this.permission(wc,permission,details.requestingUrl,undefined,details.isMainFrame)))
      this.sessions.add(contents.session)
    }
    const key=(_event:Electron.Event,value:Electron.Input)=>{
      if(!this.available(editor,true))return
      if(value.type==='keyDown' && !value.isComposing && !['Meta','Control','Alt','Shift','Escape','CapsLock'].includes(value.key))this.remember(editor)
      const command=this.agentActive(editor)?undefined:browserEditShortcut(value,process.platform)
      if(command){_event.preventDefault();this.edit(editor,command)}
    }
    const mouse=(_event:Electron.Event,value:Electron.MouseInputEvent)=>{if(value.type==='mouseUp')this.remember(editor)}
    const blur=()=>{editor.gesture=undefined}
    const navigate=()=>{editor.generation++;editor.gesture=undefined}
    const context=(_event:Electron.Event,params:Electron.ContextMenuParams)=>{
      if(!this.available(editor))return
      const english=this.language()==='en',generation=editor.generation
      const action=(command:BrowserEditCommand)=>()=>{if(editor.generation===generation)this.edit(editor,command)}
      const items:MenuItemConstructorOptions[]=[]
      let link:string|undefined
      try {if(params.linkURL && /^https?:\/\//.test(params.linkURL))link=browserUrl(params.linkURL)}catch { /* Unsupported URL schemes never reach an OS handler. */ }
      if(link && this.links) {
        const url=link,valid=()=>editor.generation===generation && this.available(editor)
        items.push({label:english?'Open link in new tab':'Ouvrir le lien dans un nouvel onglet',click:()=>{if(valid())this.links!.open(contents,url,false)}},
          {label:english?'Copy link':'Copier le lien',click:()=>{if(valid())this.links!.copy(contents,url)}},
          {label:english?'Open link in default browser':'Ouvrir le lien dans le navigateur habituel',click:()=>{if(valid())this.links!.open(contents,url,true)}},{type:'separator'})
      }
      if(params.isEditable)items.push({label:english?'Cut':'Couper',enabled:params.editFlags.canCut,click:action('cut')})
      items.push({label:english?'Copy':'Copier',enabled:params.editFlags.canCopy,click:action('copy')})
      if(params.mediaType==='image' && params.hasImageContents)items.push({label:english?'Copy image':'Copier l’image',click:()=>{if(editor.generation===generation && this.available(editor)){contents.focus();contents.copyImageAt(params.x,params.y)}}})
      if(params.isEditable)items.push(
        {label:english?'Paste':'Coller',enabled:params.editFlags.canPaste,click:action('paste')},
        {label:english?'Paste as plain text':'Coller sans mise en forme',enabled:params.editFlags.canPaste,click:action('pasteAndMatchStyle')}
      )
      items.push({type:'separator'},{label:english?'Select all':'Tout sélectionner',enabled:params.editFlags.canSelectAll,click:()=>{if(editor.generation===generation && this.available(editor)){contents.focus();contents.selectAll()}}})
      Menu.buildFromTemplate(items).popup({window:editor.window()!,frame:params.frame ?? contents.focusedFrame ?? undefined})
    }
    const destroyed=()=>{editor.remove();this.editors.delete(id)}
    contents.on('before-input-event',key);contents.on('before-mouse-event',mouse);contents.on('context-menu',context)
    contents.on('blur',blur);contents.on('did-start-loading',navigate);contents.once('destroyed',destroyed)
    editor.remove=()=>{contents.removeListener('before-input-event',key);contents.removeListener('before-mouse-event',mouse);contents.removeListener('context-menu',context);contents.removeListener('blur',blur);contents.removeListener('did-start-loading',navigate);contents.removeListener('destroyed',destroyed)}
  }
  private edit(editor:Editor,command:BrowserEditCommand):void {
    if(!this.available(editor))return
    editor.contents.focus()
    editor.contents[command]()
  }
  focus(contents:WebContents):void {const editor=this.editors.get(contents.id);if(editor && this.available(editor))contents.focus()}
  dispose():void {for(const editor of this.editors.values())editor.remove();this.editors.clear()}
}
