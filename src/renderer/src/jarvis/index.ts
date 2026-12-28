// Jarvis in the window: subscribes to the dedicated channel, runs commands in the main window only.
import * as store from '../store'
import {textDrafts} from '../composerDrafts'
import {DRAW_WHOLE_THREAD} from '../components/useTurnWindow'
import {listeningLocalServers} from '../../../shared/localServers'
import type {LocalServerSnapshot} from '../../../shared/localServers'
import {JarvisRunner} from './runner'
import {jarvisState,setJarvis} from './state'
import {isModuleEnabled} from '../../../shared/modules'

const drawWholeThread=()=>window.dispatchEvent(new Event(DRAW_WHOLE_THREAD))
let runner:JarvisRunner|null=null
let started=false

export function jarvisApi() {return typeof window!=='undefined'?window.apexJarvis:undefined}

export function createRunner():JarvisRunner {
  const api=window.apexJarvis
  return new JarvisRunner({
    jarvis:api,
    api:{
      send:async(id,text)=>{
        const {sendPreviewVoice}=await import('../components/Composer')
        if(!await sendPreviewVoice(id,text))await store.api.send(id,text,[],[])
      },
      start:(input,text)=>store.api.start(input,text,[],[]),
      browserCommand:(id,action)=>store.api.browserCommand(id,action),
      setUnread:(id,unread)=>store.api.setUnread(id,unread),
      detach:id=>store.api.detach(id),
      openArtifacts:url=>store.api.openArtifacts(url),
      localServers:id=>store.api.localServers(id)
    },
    app:store.getState,
    actions:{
      revealConversation:id=>store.revealConversation(id),select:store.select,newSession:store.newSession,setNewDraft:store.setNewDraft,
      updateSessionStrict:store.updateSessionStrict,placeInFolderStrict:store.placeInFolderStrict,respondStrict:store.respondStrict,
      forkSessionStrict:store.forkSessionStrict,interruptStrict:store.interruptStrict,setSearch:store.setSearch,toggleArchived:store.toggleArchived,
      openConversations:store.openConversations,openProjects:id=>store.openProjects(id ?? null),setCategoryCollapsed:store.setCategoryCollapsed,
      openAccounts:store.openAccounts,openActivity:store.openActivity,openDesignPalette:store.openDesignPalette,toggleBrowser:store.toggleBrowser,
      openLocalServer:store.openLocalServer,loadEarlier:id=>{drawWholeThread();return store.loadEarlier(id)}
    },
    drafts:{get:owner=>textDrafts.get(owner).text,edit:(owner,text)=>textDrafts.edit(owner,text)},
    dom:{
      visibleOrder:()=>Array.from(document.querySelectorAll('.row[data-session-id]')).map(row=>row.getAttribute('data-session-id')!).filter(Boolean),
      scroll:where=>{
        const element=document.querySelector('[data-jarvis-scroll="conversation"]')
        if(!element)return false
        if(where==='top')drawWholeThread()
        element.scrollTo({top:where==='top'?0:element.scrollHeight,behavior:'smooth'})
        return true
      },
      clickMarker:name=>{
        const element=document.querySelector(`[data-jarvis-action="${name}"]`) as HTMLButtonElement|null
        if(!element || element.disabled || element.closest('[data-jarvis="never"]'))return false
        element.click()
        return true
      },
      revealFolder:id=>requestAnimationFrame(()=>requestAnimationFrame(()=>document.getElementById(`category-heading-${id}`)?.scrollIntoView({block:'start',behavior:'smooth'}))),
      document:()=>document
    },
    listeningPorts:snapshot=>listeningLocalServers(snapshot as LocalServerSnapshot).map(server=>server.port)
  })
}

export function jarvisRunner():JarvisRunner|null {return runner}

/** Every Apex window shows the button; only the main window executes commands. Resolves once the first view is known. */
export function startJarvis(mainWindow:boolean):Promise<void> {
  const api=jarvisApi()
  if(started || !api)return Promise.resolve()
  started=true
  if(mainWindow)runner=createRunner()
  api.onMessage(message=>{
    if(message.kind==='view'){setJarvis({view:message.view});if(runner){store.renderWhileHidden(message.view.status!=='off');void runner.receive(message)}return}
    if(runner)void runner.receive(message)
  })
  const firstView=api.view().then(view=>{setJarvis({view});if(runner)store.renderWhileHidden(view.status!=='off')}).catch(()=>undefined)
  if(mainWindow) {
    void store.boot().then(()=>api.ready()).then(view=>setJarvis({view})).catch(()=>undefined)
    // Esc cancels a pending card and never reaches the composer (where Esc interrupts a response).
    window.addEventListener('keydown',event=>{
      if(event.key==='Escape' && jarvisState().card && !jarvisState().card!.dispatched){event.preventDefault();event.stopPropagation();runner?.cancelCard(true)}
    },{capture:true})
    // Typing in Apex closes the follow-up window (throttled).
    let last=0
    window.addEventListener('keydown',event=>{
      if(event.metaKey || event.altKey || event.ctrlKey || event.key.length!==1)return
      const now=Date.now()
      if(now-last<2000)return
      last=now
      void api.typed().catch(()=>undefined)
    },{capture:true})
  }
  // ⌥⌘J toggles Jarvis (matched on event.code so the keyboard layout does not matter).
  window.addEventListener('keydown',event=>{
    if(event.code==='KeyJ' && event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey){
      if(!isModuleEnabled(store.getState().prefs,'jarvis'))return
      event.preventDefault();void toggleJarvis()
    }
  })
  return firstView
}

export async function toggleJarvis():Promise<void> {
  const api=jarvisApi()
  if(!api)return
  const status=jarvisState().view?.status ?? 'off'
  const on=status==='off' || status==='paused' || status==='error'
  try {setJarvis({view:await api.setEnabled(on)})} catch(error) {store.toast(error instanceof Error?error.message:String(error))}
}
