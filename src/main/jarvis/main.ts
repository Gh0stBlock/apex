// Wires Jarvis into the Electron main process: helper path, controller, dedicated channel and IPC.
// Jarvis traffic never goes through emit(): it reaches the main window only (and the view to all
// Apex windows for their button), never detached-window conversation streams or the iPhone bridge.
import {app,BrowserWindow,ipcMain,type IpcMainInvokeEvent} from 'electron'
import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {JarvisController} from './controller'
import {VoiceHelper} from './helper'
import {ModelInstaller,modelsPresent,removeModels} from './models'
import {lastFinalText,sanitizeOutcome} from './outcome'
import {DEFAULT_JARVIS_PREFS,sanitizeJarvisPrefs,type JarvisMessage,type JarvisPrefs,type JarvisView} from '../../shared/jarvis/types'
import type {ConversationSnapshot,Prefs,RelaisEvent,SessionSummary} from '../../shared/types'
import type {PullRequestSnapshot} from '../../shared/pullRequests'
import {conversationFolder,conversationFolderLabel} from '../../shared/categories'
import {fold} from '../../shared/jarvis/fold'
import type {VoiceDecision,VoiceQuestion} from '../../shared/jarvis/cloud'
import {isModuleEnabled} from '../../shared/modules'

export interface JarvisMainDeps {
  store:{state:{prefs:Prefs};patchPrefs(patch:Partial<Prefs>):Prefs}
  main():BrowserWindow|null
  windows():BrowserWindow[]
  activeSession(window:BrowserWindow):string|null
  createMainWindow():void
  summary(id:string):SessionSummary|undefined
  summaries():SessionSummary[]
  snapshot(id:string):Promise<ConversationSnapshot>
  pullRequests(id:string):Promise<PullRequestSnapshot>
  visibleFocused(id:string):boolean
  assertUiSender(event:IpcMainInvokeEvent):void
  askClaude(question:VoiceQuestion):Promise<VoiceDecision|null>
}
export interface JarvisMain {
  observe(event:RelaisEvent):void
  restore():void
  dispose():void
  rendererGone():void
  controller:JarvisController
}

export function helperPath():string {
  return app.isPackaged?join(process.resourcesPath,'..','MacOS','apex-voice'):join(app.getAppPath(),'build','voice','apex-voice')
}
export function voiceModelsDir():string {return join(app.getPath('appData'),'Apex','voice-models')}

export function createJarvis(deps:JarvisMainDeps):JarvisMain {
  const modelsDir=voiceModelsDir()
  const prefs=():JarvisPrefs=>deps.store.state.prefs.jarvis ?? DEFAULT_JARVIS_PREFS
  let controller!:JarvisController
  const helper=new VoiceHelper(helperPath,{event:event=>controller.helperEvent(event),crashed:restarting=>controller.helperCrashed(restarting)})
  const installer=new ModelInstaller(helperPath,modelsDir)
  const bringToFront=():void=>{const main=deps.main();if(main && !main.isDestroyed()){if(main.isMinimized())main.restore();main.show();app.focus({steal:true});main.focus()}}
  const send=(window:BrowserWindow|null,message:JarvisMessage):boolean=>{
    if(!window || window.isDestroyed())return false
    window.webContents.send('apex:jarvis',message)
    return true
  }
  controller=new JarvisController({
    helper,installer,modelsDir,prefs,
    savePrefs:next=>{deps.store.patchPrefs({jarvis:sanitizeJarvisPrefs(next)})},
    modelsInstalled:()=>modelsPresent(modelsDir),
    naturalVoiceInstalled:()=>existsSync(join(modelsDir,'supertonic-3','voice_styles','M1.json')),
    helperAvailable:()=>existsSync(helperPath()),
    removeModels:()=>removeModels(modelsDir),
    focus:()=>{
      const focused=BrowserWindow.getFocusedWindow()
      const ours=focused && deps.windows().includes(focused)?focused:null
      return {focusedSessionId:ours?deps.activeSession(ours):null,appFocused:!!ours,mainFocused:!!ours && ours===deps.main()}
    },
    visibleFocused:deps.visibleFocused,
    deliver:message=>send(deps.main(),message),
    ensureMainWindow:deps.createMainWindow,
    bringToFront,
    broadcastView:view=>{for(const window of deps.windows())send(window,{kind:'view',view})},
    title:id=>deps.summary(id)?.title,
    exists:id=>!!deps.summary(id),
    lastFinalText:async id=>{try{return lastFinalText(await deps.snapshot(id))}catch{return undefined}},
    recentSessions:()=>{const since=Date.now()-86_400_000;return deps.summaries().filter(summary=>summary.lastActivityAt>=since && !summary.archived).map(summary=>summary.id)},
    pullRequests:deps.pullRequests
  })

  // Main-window-only handlers: the sender must be the main window's own UI document.
  const fromMain=(channel:string,fn:(...args:unknown[])=>unknown):void=>{
    ipcMain.handle(channel,(event,...args)=>{
      deps.assertUiSender(event)
      const main=deps.main()
      if(!main || event.sender!==main.webContents)throw new Error('Jarvis : fenêtre principale uniquement.')
      return fn(...args)
    })
  }
  // Any Apex UI window (detached windows show the button too).
  const fromUi=(channel:string,fn:(...args:unknown[])=>unknown):void=>{
    ipcMain.handle(channel,(event,...args)=>{deps.assertUiSender(event);return fn(...args)})
  }
  // Settings > Modules OFF is enforced here, not only in the UI: no microphone, download, cloud request or focus steal.
  const enabled=():boolean=>isModuleEnabled(deps.store.state.prefs,'jarvis')
  const requireEnabled=():void=>{if(!enabled())throw new Error('Active le module Jarvis dans Réglages > Modules.')}
  const gated=<A extends unknown[],R>(fn:(...args:A)=>R)=>(...args:A):R=>{requireEnabled();return fn(...args)}
  fromUi('jarvis:view',():JarvisView=>controller.view())
  fromUi('jarvis:setEnabled',(on:unknown)=>{
    if(typeof on!=='boolean')throw new Error('Choix Jarvis invalide.')
    if(on)requireEnabled()
    const view=controller.view()
    // The button resumes from pause or error instead of switching off.
    if(on && (view.status==='paused' || view.status==='error'))return controller.resume()
    return controller.setEnabled(on)
  })
  fromUi('jarvis:prefs',gated((patch:unknown)=>controller.updatePrefs(patch)))
  fromMain('jarvis:ready',()=>{if(enabled())controller.rendererBooted();return controller.view()})
  fromMain('jarvis:outcome',gated((raw:unknown)=>controller.outcome(sanitizeOutcome(raw))))
  fromMain('jarvis:speak',gated((text:unknown)=>{if(typeof text==='string' && text.length<=600)controller.speak(text)}))
  fromMain('jarvis:summary',gated((id:unknown)=>{if(typeof id!=='string' || !id || id.length>256)throw new Error('Conversation invalide.');return controller.summary(id)}))
  fromMain('jarvis:interpret',gated((text:unknown)=>{if(typeof text!=='string' || !text.trim() || text.length>2000)throw new Error('Phrase invalide.');return controller.interpret(text)}))
  fromMain('jarvis:understand',async(raw:unknown)=>{
    requireEnabled()
    if(!raw || typeof raw!=='object' || Array.isArray(raw))throw Error('Demande invalide.')
    const request=raw as Record<string,unknown>
    if(typeof request.text!=='string' || !request.text.trim() || request.text.length>2000)throw Error('Phrase invalide.')
    if(['off','error','paused','call'].includes(controller.view().status))return null
    const ids=['shownId','announcedId','lastId'] as const
    for(const key of ids)if(request[key]!==null && (typeof request[key]!=='string' || (request[key] as string).length>256))throw Error('Conversation invalide.')
    const tokens=fold(request.text).split(' ').filter(word=>word.length>=4)
    const summaries=deps.summaries().filter(item=>!item.archived)
    const scored=summaries.map(item=>({item,score:tokens.reduce((sum,word)=>sum+(fold(item.title).includes(word)?1:0),0)}))
      .sort((a,b)=>b.score-a.score || b.item.lastActivityAt-a.item.lastActivityAt)
    const selected=new Set(ids.map(key=>request[key]).filter((value):value is string=>typeof value==='string'))
    const items=[...summaries.filter(item=>selected.has(item.id)),...scored.map(row=>row.item)].filter((item,index,array)=>array.findIndex(other=>other.id===item.id)===index).slice(0,250)
    const question:VoiceQuestion={text:request.text,shownId:request.shownId as string|null,announcedId:request.announcedId as string|null,lastId:request.lastId as string|null,
      candidates:items.map(item=>({id:item.id,title:item.title.slice(0,200),folder:conversationFolderLabel(conversationFolder(item,deps.store.state.prefs.customFolders),deps.store.state.prefs.customFolders)}))}
    return deps.askClaude(question)
  })
  fromMain('jarvis:focusWindow',gated(bringToFront))
  fromMain('jarvis:typed',gated(()=>controller.userTyped()))
  fromMain('jarvis:sessionWaiting',(id:unknown)=>typeof id==='string' && deps.summary(id)?.status==='waiting')
  fromUi('jarvis:testVoice',gated(()=>controller.testVoice()))
  fromUi('jarvis:installModels',gated(()=>controller.installModels()))
  fromUi('jarvis:installVoice',gated(()=>controller.installVoice()))
  fromUi('jarvis:cancelInstall',()=>controller.cancelInstall())
  fromUi('jarvis:deleteModels',gated(()=>controller.deleteModels()))

  return {
    observe:event=>controller.observe(event),
    restore:()=>controller.restore(),
    dispose:()=>controller.dispose(),
    rendererGone:()=>controller.rendererGone(),
    controller
  }
}
