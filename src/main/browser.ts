import {pickPreviewPoint} from './previewPoint'
import {localPreview,type PreviewCapture,type PreviewPoint} from '../shared/workbench'
import { app, BrowserWindow, WebContentsView, nativeImage, clipboard,shell,webFrameMain, type Rectangle, type Session, type WebContents, type WebFrameMain } from 'electron'
import { randomUUID } from 'node:crypto'
import { browserFrameAllowed,browserSite,browserUrl,nativeBrowserBounds,redactedRequestUrl,restrictedBrowserTool,type BrowserCaller,type BrowserViewportLease } from '../shared/browser'
import type { BrowserAction, BrowserState, BrowserTab, RelaisEvent } from '../shared/types'
import { vaultEntryMatchesUrl, vaultTargetOrigin, type VaultFillField, type VaultFillResult } from '../shared/passwordVault'
import type { PasswordVault } from './passwordVault'
import {BrowserEditing} from './browserEditing'
import {browserShortcut,type BrowserFind,type BrowserShortcut} from '../shared/browserControls'
import {BrowserDownloads} from './browserDownloads'
import type {BrowserSessions} from './browserSessions'
import {existsSync,statSync} from 'node:fs'
import {AsyncLocalStorage} from 'node:async_hooks'
import {cleanUserAgent,clientHints,googleSignIn,IFRAME_RECTS,judgeUpload,mainWorldElement,modifierMask,pageCommand,parseKeyStroke,presentedHeaders,type BrowserIdentity,type KeyStroke} from './browserAgent'

interface FrameIdentity {processId:number;routingId:number}
/**
 * What a ref designated when it was read. Page refs (eN) belong to one document (`doc`). Refs inside
 * cross-origin frames (fN) are assigned here, never by the frame: `local` is the frame's own ref.
 */
interface RefDescriptor {tag:string;role?:string;label?:string;context?:string;row?:string;doc?:string;frame?:FrameIdentity;frameUrl?:string;local?:string;unique?:boolean}
/** A cross-origin frame in page coordinates: its origin, visible box, and the box of the first frame of its chain the top page cannot enter. */
interface PlacedFrame {frame:WebFrameMain;ox:number;oy:number;clip:{x0:number;y0:number;x1:number;y1:number};outer:{x:number;y:number;w:number;h:number}}
const REF = /^[ef]\d{1,12}$/
interface NetworkEntry {id:string;method:string;url:string;type?:string;status?:number;mimeType?:string;failed?:string;at:number}
interface Tab {
  nextRef?:number
  /** Last known identity of each ref, to find an element again after the page re-renders it. */
  refs?:Map<string,RefDescriptor>
  /** Agent actions render a parked tab until this time; hidden views produce no frames or input acks. */
  renderUntil?:number
  renderTimer?:NodeJS.Timeout
  /** Pixels of the last screenshot per CSS pixel: x/y coordinates use the screenshot's space. */
  shotScale?:number
  cdpReady?:boolean
  network?:NetworkEntry[]
  dialog?:{type:string;message:string;defaultPrompt?:string}
  emulation?:{width:number;height:number}
  /** Scale applied to an emulated viewport that is shrunk to fit the panel; input uses scaled coordinates. */
  emulationScale?:number
  dragData?:unknown
  agentWorld?:{key:string;contextId:number}
  /** Cross-origin frame refs: frame identity, URL and local ref to app ref, and each frame's local counter. */
  frameRefs?:Map<string,string>
  frameNext?:Map<string,number>
  nextFrameRef?:number
  /** A file chooser the page opened while intercepted (the agent answers it with browser_upload). */
  fileChooser?:{backendNodeId:number;multiple:boolean;at:number}
  interceptingFiles?:boolean
  interceptWanted?:boolean
  interceptRun?:Promise<void>
  /** Top document loader key where a vault password was injected; blocks browser_evaluate while present. */
  vaultSecretDoc?:string
  /** Sites that received a vault secret in this tab: its console stays silent until it leaves them. */
  vaultSites?:Set<string>
  /** Sites whose documents in this tab an agent script reached: none of them may receive a vault secret. */
  scripted:Set<string>
  /** Windows that can reach each other's documents (a page and the popups it opened), with the vault fills made there. */
  group:{fills:number;filling:number}
  /** First document of a popup: the page that opened it could prepare its window before the address loaded. */
  prepared?:boolean
  id: string
  sessionId: string
  view: WebContentsView
  host: BrowserWindow | null
  error?: string
  logs: string[]
  find?:BrowserFind
  findRequest?:number
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/** Off-screen tabs lay out at a desktop size, like a regular browser window. */
const PARKED: Rectangle = { x: 0, y: 0, width: 1280, height: 800 }
const RENDER_MS = 30000
const VAULT_FILLING = 'browser_evaluate est bloqué pendant un remplissage par le coffre. Réessaie dans un instant.'
const PAGE_CHANGING = 'La page change encore (chargement ou navigation). Réessaie dans un instant.'
function within<T>(task: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([task, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) })]).finally(() => clearTimeout(timer))
}
/** A ref argument: eN on the page or fN in a cross-origin frame, from the agent's last read. */
const refArg = (ref: unknown): string => { if (typeof ref !== 'string' || !REF.test(ref)) throw new Error('Utilise une référence eN ou fN issue du dernier browser_read.'); return ref }
const finite = (value: unknown, name: string): number => { const n = Number(value); if (!Number.isFinite(n) || Math.abs(n) > 100000) throw new Error(`${name} invalide.`); return n }

/** Chromium views with no Node integration. Inactive surfaces are hidden; their WebContents are retained. */
export class BrowserController {
  private tabs = new Map<string, Tab[]>()
  private selected = new Map<string, string>()
  private parking: BrowserWindow | null = null
  private viewports = new Map<number, { sessionId: string; bounds: Rectangle; window: BrowserWindow }>()
  private displayed = new Map<number, Tab>()
  private activeSessions=new Map<number,string>()
  private viewportLeases=new Map<number,{revision:number;released:boolean}>()
  private observedWindows=new Map<number,{window:BrowserWindow;changed:()=>void;key:(event:Electron.Event,input:Electron.Input)=>void}>()
  private controls=new Map<number,string>()
  private restored=new Set<string>()
  private restoring=false
  private downloads:BrowserDownloads
  private disposed = false
  private editing:BrowserEditing
  /** Authorization of the tool call running in this async context, re-checked before any input reaches the page. */
  private calls = new AsyncLocalStorage<{check:()=>void}>()
  private checkCall(): void { this.calls.getStore()?.check() }

  constructor(private window: () => BrowserWindow | null, private emit: (event: RelaisEvent) => void,private language:()=> 'fr'|'en'=()=> 'fr',private saved?:BrowserSessions,private options:{protectedFiles?:()=>string[];protectedDirs?:()=>string[];unattended?:(conversationId:string)=>boolean;vault?:PasswordVault}={}) {
    this.editing=new BrowserEditing(language,{copy:(contents,url)=>{void clipboard.writeText(url).catch(()=>{const tab=this.findContents(contents);if(tab)this.error(tab,this.language()==='en'?'Could not copy the link.':'Impossible de copier le lien.')})},open:(contents,url,external)=>{
      const tab=this.findContents(contents)
      if(!tab)return
      if(external)void shell.openExternal(url).catch(()=>this.error(tab,'Impossible d’ouvrir le navigateur habituel.'))
      else void this.action(tab.sessionId,{kind:'new',url}).then(()=>this.editing.focus(this.tab(tab.sessionId).view.webContents)).catch(error=>this.error(tab,(error as Error).message))
    }})
    this.downloads=new BrowserDownloads({folder:()=>app.getPath('downloads'),owner:contents=>this.findContents(contents)?.sessionId,allowed:id=>!this.options.unattended?.(id),changed:id=>this.update(id),open:async path=>{const error=await shell.openPath(path);if(error)throw Error(error)},reveal:path=>shell.showItemInFolder(path)})
  }
  async capturePoint(id: string, tabId: string, owner: BrowserWindow, previous?: string): Promise<PreviewCapture | null> {
    const tab = this.tab(id)
    const wc = tab.view.webContents
    const url = wc.getURL()
    const active = () => !wc.isDestroyed() && !owner.isDestroyed() && this.displayed.get(owner.webContents.id) === tab && this.selected.get(id) === tabId && wc.getURL() === url
    if (tab.id !== tabId || !localPreview(url) || !active() || (previous !== undefined && (typeof previous !== 'string' || previous.length > 8192))) throw Error('Open the local preview first.')
    wc.focus()
    const code = '(' + pickPreviewPoint.toString() + ')(' + (previous ? JSON.stringify(previous) : '') + ')'
    const point = await within(wc.executeJavaScriptInIsolatedWorld(1010, [{code}]), 47000, 'Selection expired.') as PreviewPoint | null
    if (!point) return null
    if (!active()) throw Error('Preview changed. Select the element again.')
    const capture = await this.cdp(tab, 'Page.captureScreenshot', {format:'jpeg', quality:82, fromSurface:true}, 6000)
    if (!active() || typeof capture?.data !== 'string' || !capture.data || capture.data.length > 10_000_000) throw Error('Preview capture unavailable.')
    return {...point, image: capture.data}
  }
  private findContents(contents:WebContents):Tab|undefined {for(const tabs of this.tabs.values()){const tab=tabs.find(tab=>tab.view.webContents===contents);if(tab)return tab}return}
  private error(tab:Tab,message:string):void {tab.error=message;this.update(tab.sessionId)}
  private save(id:string):void {
    if(!this.saved || this.disposed || this.restoring)return
    const state=this.state(id);this.saved.set(id,{urls:state.tabs.map(tab=>tab.url),active:Math.max(0,state.tabs.findIndex(tab=>tab.id===state.activeTabId))})
  }
  restore(id:string):BrowserState {
    if(!this.restored.has(id)) {
      this.restored.add(id)
      if(!this.tabs.get(id)?.length) {
        const saved=this.saved?.get(id)
        if(saved){this.restoring=true;try {for(const url of saved.urls)this.create(id,url,undefined,false);const tab=this.tabs.get(id)?.[saved.active];if(tab)this.selected.set(id,tab.id)}finally{this.restoring=false}this.update(id)}
      }
    }
    return this.state(id)
  }
  private focus(tab:Tab,target:'address'|'find'|'conversations'|'page'):void {
    const host=tab.host
    if(!host || host.isDestroyed() || this.displayed.get(host.webContents.id)!==tab)return
    if(target==='page'){this.controls.delete(host.webContents.id);this.editing.focus(tab.view.webContents)}
    else {this.controls.set(host.webContents.id,tab.sessionId);host.webContents.focus()}
    host.webContents.send('relais:event',{type:'browser-focus',sessionId:tab.sessionId,target} satisfies RelaisEvent)
  }
  setControlsFocused(id:string,focused:boolean,window:BrowserWindow|null):void {
    if(!window || window.isDestroyed())return
    if(focused && this.activeSessions.get(window.webContents.id)!==id)return
    if(focused && typeof id==='string' && id.length>0 && id.length<=180){this.observeWindow(window);this.controls.set(window.webContents.id,id)}
    else if(this.controls.get(window.webContents.id)===id)this.controls.delete(window.webContents.id)
  }
  private shortcut(tab:Tab,command:BrowserShortcut):void {
    if(command==='address' || command==='conversations'){this.focus(tab,command);return}
    if(command==='find'){tab.find ??={query:'',matches:0,active:0,searching:false};this.update(tab.sessionId);this.focus(tab,'find');return}
    if(command==='stop') {if(tab.find){void this.action(tab.sessionId,{kind:'stopFind'});this.focus(tab,'page')}else tab.view.webContents.stop();return}
    if(command==='previous' || command==='next') {const tabs=this.tabs.get(tab.sessionId) ?? [],index=tabs.indexOf(tab),next=tabs[(index+(command==='next'?1:tabs.length-1))%tabs.length];if(next)void this.action(tab.sessionId,{kind:'activate',tabId:next.id});return}
    const action:BrowserAction=command==='new'?{kind:'new'}:command==='close'?{kind:'close',tabId:tab.id}:command.startsWith('zoom')?{kind:'zoom',direction:command==='zoomIn'?1:command==='zoomOut'?-1:0}:{kind:command as 'reload'|'back'|'forward'}
    void this.action(tab.sessionId,action).then(()=>{if(command==='new'){const next=this.tab(tab.sessionId);this.focus(next,'address')}}).catch(error=>this.error(tab,(error as Error).message))
  }

  state(sessionId: string): BrowserState {
    return {
      tabs: (this.tabs.get(sessionId) ?? []).filter((t) => !t.view.webContents.isDestroyed()).map((t): BrowserTab => {
        const wc = t.view.webContents
        return { id: t.id, title: wc.getTitle() || 'Nouvel onglet', url: wc.getURL() || 'about:blank', loading: wc.isLoading(), canGoBack: wc.navigationHistory.canGoBack(), canGoForward: wc.navigationHistory.canGoForward(), error: t.error,zoom:wc.getZoomFactor(),find:t.find }
      }),
      activeTabId: this.selected.get(sessionId) ?? null,downloads:this.downloads.list(sessionId)
    }
  }

  private update(sessionId: string, reveal = false): void {
    this.layout()
    this.emit({ type: 'browser', sessionId, state: this.state(sessionId), reveal })
  }

  private hiddenHost(): BrowserWindow {
    if (!this.parking || this.parking.isDestroyed()) {
      this.parking = new BrowserWindow({ show: false, width: PARKED.width, height: PARKED.height, skipTaskbar: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
    }
    return this.parking
  }

  private attach(tab: Tab, host: BrowserWindow, bounds: Rectangle,visible=true): void {
    if (tab.host !== host) {
      tab.view.setVisible(false)
      if (tab.host && !tab.host.isDestroyed()) tab.host.contentView.removeChildView(tab.view)
      host.contentView.addChildView(tab.view)
      tab.host = host
    }
    if (host !== this.parking) void this.interceptFiles(tab, false)
    const previous = tab.view.getBounds()
    tab.view.setBounds(bounds)
    tab.view.setVisible(visible)
    if (tab.emulation && (previous.width !== bounds.width || previous.height !== bounds.height)) void this.applyEmulation(tab).catch(() => undefined)
  }

  /** An emulated desktop viewport is scaled down to fit a narrower panel, so the user sees all of it. */
  private async applyEmulation(tab: Tab): Promise<void> {
    if (!tab.emulation || tab.view.webContents.isDestroyed() || !tab.view.webContents.debugger.isAttached()) return
    const { width, height } = tab.emulation, bounds = tab.view.getBounds()
    const scale = Math.min(1, bounds.width > 0 ? bounds.width / width : 1, bounds.height > 0 ? bounds.height / height : 1)
    await tab.view.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: width < 600, ...(scale < 1 ? { scale } : {}) })
    tab.emulationScale = scale < 1 ? scale : undefined
  }

  private layout(): void {
    if (this.disposed) return
    const wanted = new Map<number, Tab>()
    const owner = new Map<Tab, number>()
    const boundsByWindow=new Map<number,Rectangle>()
    for (const [id, viewport] of this.viewports) {
      if (viewport.window.isDestroyed() || viewport.window.webContents.isDestroyed() || this.activeSessions.get(id)!==viewport.sessionId) continue
      const bounds=nativeBrowserBounds(viewport.bounds,viewport.window.webContents.getZoomFactor(),viewport.window.getContentBounds())
      if(!bounds)continue
      const target = (this.tabs.get(viewport.sessionId) ?? []).find((t) => t.id === this.selected.get(viewport.sessionId))
      if (target && !target.view.webContents.isDestroyed()) { wanted.set(id, target); owner.set(target, id);boundsByWindow.set(id,bounds) }
    }
    // Include any orphaned real-window attachment, not only the last displayed-map snapshot.
    for(const tabs of this.tabs.values())for(const tab of tabs)if(tab.host && tab.host!==this.parking && !owner.has(tab) && !tab.view.webContents.isDestroyed())this.attach(tab,this.hiddenHost(),PARKED,this.rendering(tab))
    this.displayed.clear()
    for (const [id, tab] of wanted) if (owner.get(tab) === id) {
      const viewport = this.viewports.get(id)!
      this.attach(tab, viewport.window, boundsByWindow.get(id)!)
      this.displayed.set(id, tab)
    }
  }

  setActiveSession(sessionId:string,window=this.window()):void {
    if(!window || window.isDestroyed())return
    const id=window.webContents.id
    if(this.activeSessions.get(id)===sessionId)return
    this.activeSessions.set(id,sessionId)
    const lease=this.viewportLeases.get(id)
    if(lease)lease.released=true
    this.viewports.delete(id);this.controls.delete(id);this.layout()
  }
  /** A new renderer document gets a fresh revision space; old-frame IPC is rejected by the UI boundary. */
  resetWindow(sessionId:string,window:BrowserWindow):void {this.windowClosed(window);this.setActiveSession(sessionId,window)}

  setViewport(sessionId: string, bounds: Rectangle | null, window = this.window(),lease?:BrowserViewportLease): void {
    if (!window || window.isDestroyed()) return
    const id = window.webContents.id
    if(this.activeSessions.get(id)!==sessionId)return
    const previous=this.viewportLeases.get(id)
    if(lease) {
      if(!Number.isSafeInteger(lease.revision) || lease.revision<=0 || lease.release!==undefined && typeof lease.release!=='boolean')throw Error('Propriétaire du navigateur invalide.')
      if(previous && (lease.revision<previous.revision || lease.revision===previous.revision && previous.released))return
      this.viewportLeases.set(id,{revision:lease.revision,released:lease.release===true})
      if(lease.release)bounds=null
    }else if(previous)return // Do not let an unversioned message bypass an established renderer lease.
    if (!bounds) {
      if (this.viewports.get(id)?.sessionId === sessionId) this.viewports.delete(id)
      if(this.controls.get(id)===sessionId)this.controls.delete(id)
    } else {
      if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) throw new Error('Dimensions du navigateur invalides')
      this.observeWindow(window)
      this.viewports.delete(id)
      this.viewports.set(id, { sessionId, window, bounds:{...bounds} })
    }
    this.layout()
  }

  windowClosed(window = this.window()): void {
    if (!window) return
    this.unobserveWindow(window.webContents.id)
    this.viewports.delete(window.webContents.id)
    this.controls.delete(window.webContents.id)
    this.activeSessions.delete(window.webContents.id);this.viewportLeases.delete(window.webContents.id)
    this.layout()
  }
  private observeWindow(window:BrowserWindow):void {
    const id=window.webContents.id
    if(this.observedWindows.has(id))return
    const changed=()=>this.layout()
    const key=(event:Electron.Event,input:Electron.Input)=>{
      const sessionId=this.controls.get(id),tab=this.displayed.get(id)
      if(!sessionId || tab && tab.sessionId!==sessionId || !window.isFocused() || !window.webContents.isFocused())return
      const command=browserShortcut(input,process.platform)
      if(!command)return
      event.preventDefault()
      if(tab)this.shortcut(tab,command)
      else if(command==='new')void this.action(sessionId,{kind:'new'}).then(()=>window.webContents.send('relais:event',{type:'browser-focus',sessionId,target:'address'} satisfies RelaisEvent)).catch(()=>{})
      else if(command==='address' || command==='conversations')window.webContents.send('relais:event',{type:'browser-focus',sessionId,target:command} satisfies RelaisEvent)
    }
    window.on('resize',changed).on('enter-full-screen',changed).on('leave-full-screen',changed).on('restore',changed).on('show',changed)
    window.webContents.on('zoom-changed',changed)
    window.webContents.on('before-input-event',key)
    this.observedWindows.set(id,{window,changed,key})
  }
  private unobserveWindow(id:number):void {
    const entry=this.observedWindows.get(id)
    if(!entry)return
    entry.window.removeListener('resize',entry.changed).removeListener('enter-full-screen',entry.changed).removeListener('leave-full-screen',entry.changed).removeListener('restore',entry.changed).removeListener('show',entry.changed)
    entry.window.webContents.removeListener('zoom-changed',entry.changed)
    entry.window.webContents.removeListener('before-input-event',entry.key)
    this.observedWindows.delete(id)
  }

  private create(sessionId: string, navigate = 'about:blank', popupContents?: WebContents,reveal=true,opener?:Tab): Tab {
    if (this.disposed) throw new Error('Le navigateur se ferme')
    if ((this.tabs.get(sessionId)?.length ?? 0) >= 12) throw new Error('Ferme un onglet avant d’en ouvrir un autre (12 maximum par conversation).')
    const view = new WebContentsView({ ...(popupContents ? { webContents: popupContents } : {}), webPreferences: { partition: 'persist:relais-browser', sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true } })
    // A window opened without a link back (noopener) is out of reach of the page that opened it.
    const linked = popupContents?.opener === null ? undefined : opener
    const tab: Tab = { id: randomUUID(), sessionId, view, host: null, logs: [], scripted: new Set(linked?.scripted), group: linked?.group ?? { fills: 0, filling: 0 }, prepared: !!linked }
    this.tabs.set(sessionId, [...(this.tabs.get(sessionId) ?? []), tab])
    this.selected.set(sessionId, tab.id)
    this.attach(tab, this.hiddenHost(), PARKED,false)
    const wc = view.webContents
    this.prepareSession(wc.session)
    // A session user agent only applies to contents created afterwards: set it on this tab as well.
    if (typeof wc.setUserAgent === 'function' && typeof wc.getUserAgent === 'function') wc.setUserAgent(cleanUserAgent(wc.getUserAgent()))
    this.downloads.register(wc.session)
    // Embedded tabs do not own their host's geometry, including OAuth popup moveTo/resizeTo calls.
    wc.on('content-bounds-updated',event=>event.preventDefault())
    this.editing.register(wc,()=>tab.host,()=>!!tab.host && this.displayed.get(tab.host.webContents.id)===tab)
    wc.on('before-input-event',(event,input)=>{
      if(!tab.host || !tab.host.isFocused() || !wc.isFocused() || this.displayed.get(tab.host.webContents.id)!==tab)return
      const command=browserShortcut(input,process.platform)
      if(command && (command!=='stop' || tab.find || wc.isLoading())){event.preventDefault();this.shortcut(tab,command)}
    })
    // A page asking "leave this page?" never gets a native prompt: a synchronous dialog freezes the whole
    // main process (iPhone link included) until someone answers, and agents close and navigate tabs
    // unattended. Leave the page, as an automated browser does.
    wc.on('will-prevent-unload',event=>event.preventDefault())
    wc.on('found-in-page',(_event,result)=>{if(tab.find && result.requestId===tab.findRequest){tab.find={...tab.find,matches:result.matches,active:result.activeMatchOrdinal,searching:!result.finalUpdate};this.update(sessionId)}})
    wc.on('did-finish-load',()=>{tab.error=undefined;changed()})
    wc.on('render-process-gone',()=>this.error(tab,this.language()==='en'?'The page stopped responding. Reload to retry.':'La page s’est arrêtée. Recharge-la pour réessayer.'))
    const changed = () => this.update(sessionId)
    wc.on('did-start-loading', changed)
    wc.on('did-stop-loading', changed)
    wc.on('did-frame-navigate', (_event, url, _code, _status, mainFrame) => this.newDocument(tab, url, mainFrame))
    wc.on('did-navigate', ()=>{tab.find=undefined;tab.findRequest=undefined;tab.fileChooser=undefined;tab.vaultSecretDoc=undefined;this.save(sessionId);changed()})
    wc.on('did-navigate-in-page', ()=>{this.save(sessionId);changed()})
    wc.on('page-title-updated', changed)
    wc.on('did-fail-load', (_e, code, description, _url, mainFrame) => { if (mainFrame && code !== -3) { tab.error = description; changed() } })
    wc.on('will-navigate', (event, url) => { try { browserUrl(url) } catch { event.preventDefault() } })
    // HTTP redirects and frame navigations are judged like typed addresses (link-local metadata, credentials, OS schemes).
    wc.on('will-redirect', (event: any, url?: string) => { if (!browserFrameAllowed(event?.url ?? url ?? '', event?.isMainFrame !== false)) event.preventDefault() })
    wc.on('will-frame-navigate', (event: any) => { if (!browserFrameAllowed(event?.url ?? '', event?.isMainFrame === true)) event.preventDefault() })
    wc.on('did-start-navigation', (details: any, url?: string, isSameDocument?: boolean, isMainFrame?: boolean) => {
      if ((details?.isMainFrame ?? isMainFrame) && !(details?.isSameDocument ?? isSameDocument)) this.presentIdentity(wc, details?.url ?? url ?? '')
    })
    wc.on('console-message', (event) => { if (this.consoleSilent(tab)) return; tab.logs.push(`${event.level}: ${event.message}`.slice(0, 2000)); if (tab.logs.length > 100) tab.logs.shift() })
    wc.setWindowOpenHandler(({ url }) => {
      try { browserUrl(url) } catch { return { action: 'deny' } }
      if ((this.tabs.get(sessionId)?.length ?? 0) >= 12) return { action: 'deny' }
      // Electron's custom tab factory keeps window.opener for official website OAuth popups.
      return { action: 'allow', overrideBrowserWindowOptions: { webPreferences: { partition: 'persist:relais-browser', sandbox: true, contextIsolation: true, nodeIntegration: false } }, createWindow: (options) => this.create(sessionId, 'about:blank', (options as typeof options & { webContents: WebContents }).webContents,true,tab).view.webContents }
    })
    wc.once('destroyed', () => {
      clearTimeout(tab.renderTimer)
      try{tab.view.setVisible(false);if(tab.host && !tab.host.isDestroyed())tab.host.contentView.removeChildView(tab.view)}catch{ /* Native teardown can already have detached this view. */ }
      tab.host=null
      const list=this.tabs.get(sessionId) ?? [],index=list.indexOf(tab),next=list[index+1] ?? list[index-1]
      this.tabs.set(sessionId, list.filter((t) => t !== tab))
      if (this.selected.get(sessionId) === tab.id) this.selected.set(sessionId,next?.id ?? '')
      for (const [id, displayed] of this.displayed) if (displayed === tab) this.displayed.delete(id)
      if (!this.disposed) {this.save(sessionId);changed()}
    })
    if (!popupContents) void wc.loadURL(browserUrl(navigate)).catch((e) => { if (!String(e.message).includes('ERR_ABORTED')) tab.error = (e as Error).message; changed() })
    this.update(sessionId, reveal)
    this.save(sessionId)
    return tab
  }

  private tab(sessionId: string, tabId?: string, create = false): Tab {
    const list = this.tabs.get(sessionId) ?? []
    const id = tabId ?? this.selected.get(sessionId)
    const tab = list.find((t) => t.id === id && !t.view.webContents.isDestroyed())
    if (tabId && !tab) throw new Error('Onglet introuvable dans cette conversation')
    if (tab) return tab
    if (create) return this.create(sessionId)
    throw new Error('Aucun onglet ouvert. Ouvre une adresse ou crée un onglet.')
  }

  async action(sessionId: string, action: BrowserAction): Promise<BrowserState> {
    if (!sessionId || typeof sessionId !== 'string' || sessionId.length > 180) throw new Error('Conversation invalide')
    if(!action || typeof action!=='object')throw Error('Action de navigateur invalide.')
    if(action.kind==='download'){await this.downloads.action(sessionId,action.id,action.action);return this.state(sessionId)}
    if (action.kind === 'new') this.create(sessionId, browserUrl(action.url ?? 'about:blank'))
    else if (action.kind === 'activate') {
      if (!action.tabId) throw new Error('Onglet requis')
      this.tab(sessionId, action.tabId); this.selected.set(sessionId, action.tabId)
    }
    else if (action.kind === 'close') (this.tabs.get(sessionId) ?? []).find((t) => t.id === action.tabId)?.view.webContents.close({waitForBeforeUnload:true})
    else {
      const tab = this.tab(sessionId, action.kind === 'navigate' ? action.tabId : undefined, action.kind === 'navigate' && !action.tabId)
      const wc = tab.view.webContents
      tab.error = undefined
      if (action.kind === 'navigate') {
        const url = browserUrl(action.url)
        this.selected.set(sessionId, tab.id)
        this.update(sessionId, true)
        // Return once the new document is ready, plus a short grace for its load: pages that never
        // finish loading (challenge pages, live dashboards, long polling) must not block for 25 s.
        let ready: () => void = () => undefined
        const domReady = new Promise<void>((resolve) => { ready = resolve; wc.once('dom-ready', ready) })
        const loaded = wc.loadURL(url)
        try {
          await Promise.race([loaded, domReady.then(() => Promise.race([loaded, pause(3000)])), pause(25000).then(() => { throw new Error('La page met trop de temps à charger') })])
        } catch (e) { if (!String((e as Error).message).includes('ERR_ABORTED')) tab.error = (e as Error).message }
        finally { wc.removeListener('dom-ready', ready) }
      } else if(action.kind==='find') {
        if(typeof action.query!=='string' || action.query.length>300)throw Error('Recherche de page invalide.')
        const next=action.next===true && tab.find?.query===action.query
        tab.find={query:action.query,matches:next?tab.find!.matches:0,active:next?tab.find!.active:0,searching:!!action.query}
        if(action.query)tab.findRequest=wc.findInPage(action.query,{findNext:next,forward:action.forward!==false})
        else {tab.findRequest=undefined;wc.stopFindInPage('clearSelection')}
      } else if(action.kind==='stopFind'){tab.find=undefined;tab.findRequest=undefined;wc.stopFindInPage('clearSelection');this.focus(tab,'page')}
      else if(action.kind==='focusPage')this.focus(tab,'page')
      else if(action.kind==='zoom'){if(![-1,0,1].includes(action.direction))throw Error('Zoom invalide.');wc.setZoomFactor(action.direction===0?1:Math.max(0.5,Math.min(3,Math.round((wc.getZoomFactor()+action.direction*0.1)*10)/10)))}
      else if (action.kind === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
      else if (action.kind === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
      else if (action.kind === 'reload') wc.reload()
    }
    this.update(sessionId)
    if(['new','activate','close','navigate'].includes(action.kind))this.save(sessionId)
    if(action.kind==='activate')this.editing.focus(this.tab(sessionId,action.tabId).view.webContents)
    return this.state(sessionId)
  }

  private prepared = new WeakSet<Session>()
  /** Electron's own user agent and the clean one, once the browser session is prepared. */
  private identity?: BrowserIdentity
  /**
   * Present the browser as the Chromium it is, with the client hints Chromium normally sends, except
   * on Google sign-in, which only accepts Electron's own identity.
   */
  private prepareSession(ses: Session): void {
    if (!ses || this.prepared.has(ses) || typeof ses.setUserAgent !== 'function' || typeof ses.getUserAgent !== 'function') return
    this.prepared.add(ses)
    const native = ses.getUserAgent(), identity: BrowserIdentity = { native, clean: cleanUserAgent(native), hints: clientHints(process.versions.chrome ?? '0') }
    this.identity = identity
    ses.setUserAgent(identity.clean)
    ses.webRequest?.onBeforeSendHeaders((details, callback) => callback({ requestHeaders: presentedHeaders(details, identity) }))
  }
  /** Before a page loads, give the tab the identity its site expects, so its scripts read the same one as its requests. */
  private presentIdentity(wc: WebContents, url: string): void {
    const identity = this.identity
    if (!identity || wc.isDestroyed() || typeof wc.setUserAgent !== 'function' || typeof wc.getUserAgent !== 'function') return
    const wanted = googleSignIn(url) ? identity.native : identity.clean
    if (wc.getUserAgent() !== wanted) wc.setUserAgent(wanted)
  }

  private rendering(tab: Tab): boolean { return (tab.renderUntil ?? 0) > Date.now() }

  /**
   * Cross-origin frames (payment fields, sign-in widgets, 3-D Secure) cannot be read from the parent
   * page. Locate each one through its parent frame, then run the page agent inside it.
   */
  private async crossFrames(tab: Tab): Promise<PlacedFrame[]> {
    const out: PlacedFrame[] = []
    const main = tab.view.webContents.mainFrame
    const visit = async (parent: WebFrameMain, ox: number, oy: number, clip: PlacedFrame['clip'], outer: PlacedFrame['outer'] | undefined, depth: number): Promise<void> => {
      const children = (parent.frames ?? []).filter((frame) => !frame.isDestroyed())
      if (!children.length || depth > 4 || out.length >= 16) return
      let rects: { name: string; src: string; x: number; y: number; w: number; h: number }[] = []
      try { rects = await within(parent.executeJavaScript(IFRAME_RECTS) as Promise<typeof rects>, 3000, 'frames') } catch { return }
      const free = [...rects]
      const take = (test: (rect: typeof rects[number]) => boolean) => { const index = free.findIndex(test); return index < 0 ? undefined : free.splice(index, 1)[0] }
      const matched = children.map((child) => take((rect) => !!rect.name && rect.name === child.name) ?? take((rect) => !!rect.src && rect.src === child.url))
      for (let i = 0; i < children.length; i++) {
        const child = children[i], rect = matched[i] ?? (free.length === children.length - matched.filter(Boolean).length ? free.shift() : undefined)
        if (!rect || ![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite) || rect.w < 1 || rect.h < 1) continue
        const x = ox + rect.x, y = oy + rect.y
        // A frame owns only the part of its box that every ancestor actually shows.
        const box = { x0: Math.max(clip.x0, x), y0: Math.max(clip.y0, y), x1: Math.min(clip.x1, x + rect.w), y1: Math.min(clip.y1, y + rect.h) }
        if (box.x1 - box.x0 < 1 || box.y1 - box.y0 < 1) continue
        const sealed = outer ?? (child.origin !== main?.origin ? { x, y, w: rect.w, h: rect.h } : undefined)
        if (child.origin !== parent.origin && sealed) out.push({ frame: child, ox: x, oy: y, clip: box, outer: sealed })
        await visit(child, x, y, box, sealed, depth + 1)
      }
    }
    if (main) await visit(main, 0, 0, { x0: -Infinity, y0: -Infinity, x1: Infinity, y1: Infinity }, undefined, 0)
    return out
  }

  /** Run a page-agent command in the frame that owns a ref (top page isolated world, or a cross-origin frame); throws its error. */
  private async pageFor(tab: Tab, ref: string | undefined, command: string, args: Record<string, unknown>): Promise<any> {
    const descriptor = ref ? tab.refs?.get(ref) : undefined
    if (ref && !descriptor) throw new Error(`Référence ${ref} inconnue sur cet onglet : relis la page avec browser_read.`)
    const owner = descriptor?.frame
    // Only a ref whose identity was unique on the page may be found again after a re-render.
    const identity = descriptor && descriptor.unique !== false ? { tag: descriptor.tag, role: descriptor.role, label: descriptor.label, context: descriptor.context, row: descriptor.row } : undefined
    if (!owner) {
      const result = await this.page(tab, command, { ...args, descriptor: identity }, descriptor?.doc)
      if (result.error) throw new Error(result.message)
      return result
    }
    const frame = webFrameMain.fromId(owner.processId, owner.routingId)
    if (!frame || frame.isDestroyed() || frame.url !== descriptor.frameUrl) throw new Error(`Référence ${ref} périmée : son cadre a changé. Relis la page.`)
    const placed = (await this.crossFrames(tab)).find((entry) => entry.frame.processId === owner.processId && entry.frame.routingId === owner.routingId)
    if (!placed) throw new Error(`Référence ${ref} : son cadre n’est plus visible. Relis la page.`)
    this.checkCall()
    // The frame runs its own copy of the agent in its main world: treat everything it returns as untrusted.
    const local = { ...args, ref: descriptor.local, descriptor: identity }
    const result: any = await within(frame.executeJavaScript(pageCommand(command, local)), 12000, 'La page ne répond pas.').catch(() => { throw new Error('Le cadre ne répond pas. Réessaie ou utilise les coordonnées de la capture.') })
    const text = (value: unknown, size: number) => typeof value === 'string' ? value.slice(0, size) : undefined
    if (!result || typeof result !== 'object') throw new Error('Réponse du cadre invalide. Relis la page.')
    if (result.error) throw new Error(text(result.message, 300) ?? 'Erreur du cadre.')
    if (result.x === undefined && result.y === undefined) return { ok: true, value: text(result.value, 200), toggle: typeof result.toggle === 'boolean' ? result.toggle : undefined }
    const x = Number(result.x) + placed.ox, y = Number(result.y) + placed.oy
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < placed.clip.x0 || x > placed.clip.x1 || y < placed.clip.y0 || y > placed.clip.y1) throw new Error(`Référence ${ref} : le cadre indique une position hors de ses limites. Utilise les coordonnées de la capture.`)
    return { x, y, label: text(result.label, 160), covered: text(result.covered, 160), hiddenInput: result.hiddenInput === true, reResolved: result.reResolved === true, outer: placed.outer }
  }

  /** Intercept file pickers while the agent works on a tab the user does not see: no native dialog opens. */
  private interceptFiles(tab: Tab, enabled: boolean): Promise<void> {
    tab.interceptWanted = enabled
    if (!enabled) tab.fileChooser = undefined
    const wc = tab.view.webContents
    // Commands are sent one at a time so a later "disable" can never overtake an earlier "enable".
    const converge = async () => {
      while (tab.interceptingFiles !== tab.interceptWanted) {
        const want = tab.interceptWanted
        if (wc.isDestroyed()) return
        if (!want && !wc.debugger.isAttached()) { tab.interceptingFiles = false; return } // No session, nothing intercepted.
        try { await this.cdp(tab, 'Page.setInterceptFileChooserDialog', { enabled: want }, 4000); tab.interceptingFiles = want } catch { tab.interceptingFiles = undefined; return }
      }
    }
    tab.interceptRun = (tab.interceptRun ?? Promise.resolve()).then(converge, converge)
    return tab.interceptRun
  }

  /** Watches for a main-frame navigation started by an agent action, to read the new page rather than the old one. */
  private watchNavigation(wc: WebContents): { started: () => boolean; settled: () => boolean; ready: (ms: number) => Promise<void>; dispose: () => void } {
    let started = false, settled = false, settle: () => void = () => undefined
    const done = new Promise<void>((resolve) => { settle = resolve })
    const start = (details: any, _url?: string, isSameDocument?: boolean, isMainFrame?: boolean) => {
      if ((details?.isMainFrame ?? isMainFrame) && !(details?.isSameDocument ?? isSameDocument)) { started = true; settled = false }
    }
    const finish = () => { if (started) { settled = true; settle() } }
    // A sub-frame failing (old iframes cancelled at commit) is not the end of the main navigation.
    const failed = (_event: unknown, _code?: number, _description?: string, _url?: string, isMainFrame?: boolean) => { if (isMainFrame !== false) finish() }
    wc.on('did-start-navigation', start); wc.on('dom-ready', finish); wc.on('did-fail-load', failed); wc.on('did-fail-provisional-load', failed); wc.on('did-stop-loading', finish)
    return {
      started: () => started, settled: () => settled,
      ready: (ms) => within(done, ms, 'navigation').catch(() => undefined),
      dispose: () => { wc.removeListener('did-start-navigation', start); wc.removeListener('dom-ready', finish); wc.removeListener('did-fail-load', failed); wc.removeListener('did-fail-provisional-load', failed); wc.removeListener('did-stop-loading', finish) }
    }
  }

  /**
   * A parked tab is hidden, so Chromium paints nothing and never acknowledges input. While an agent
   * acts on it, show it inside the never-shown parking window: frames and input work, nothing
   * appears on screen. It hides again 30 s after the last action, to keep background tabs idle.
   */
  private async render(tab: Tab): Promise<void> {
    const wc = tab.view.webContents
    if (wc.isDestroyed()) return
    const already = this.rendering(tab)
    tab.renderUntil = Date.now() + RENDER_MS
    wc.setBackgroundThrottling(false)
    if (tab.host === this.parking) tab.view.setVisible(true)
    clearTimeout(tab.renderTimer)
    tab.renderTimer = setTimeout(() => {
      if (this.rendering(tab) || wc.isDestroyed()) return
      wc.setBackgroundThrottling(true)
      if (tab.host === this.parking) tab.view.setVisible(false)
      void this.interceptFiles(tab, false)
    }, RENDER_MS + 200)
    tab.renderTimer.unref?.()
    // A newly shown surface needs a moment to produce its first frame.
    if (!already) await pause(200)
  }

  private async cdp(tab: Tab, method: string, params: Record<string, unknown> = {}, timeout = 8000): Promise<any> {
    const wc = tab.view.webContents
    if (wc.isDestroyed()) throw new Error('Onglet fermé.')
    if (!wc.debugger.isAttached()) {
      try { wc.debugger.attach('1.3') } catch { throw new Error('Contrôle de la page indisponible : les outils de développement sont peut-être ouverts sur cet onglet.') }
      tab.cdpReady = false
    }
    if (!tab.cdpReady) {
      tab.cdpReady = true
      wc.debugger.removeAllListeners('message')
      wc.debugger.on('message', (_event, name: string, payload: any) => this.cdpEvent(tab, name, payload))
      wc.debugger.once('detach', () => { tab.cdpReady = false; tab.interceptingFiles = undefined })
      // A page blocked by its own dialog must not hang the call: bounded setup.
      await within(Promise.all([wc.debugger.sendCommand('Network.enable', { maxTotalBufferSize: 1000000, maxResourceBufferSize: 100000, maxPostDataSize: 0 }), wc.debugger.sendCommand('Page.enable', {})]), 5000, 'setup').catch(() => undefined)
      if (tab.emulation) await this.applyEmulation(tab).catch(() => undefined)
    }
    if (!/^(Input\.|DOM\.setFileInputFiles|Runtime\.(evaluate|callFunctionOn)|Page\.handleJavaScriptDialog)/.test(method)) return within(wc.debugger.sendCommand(method, params), timeout, 'La page ne répond pas. Réessaie après son chargement.')
    this.checkCall()
    // Agent input and scripts never count as the person's gesture for clipboard access.
    const done = this.editing.agent(wc)
    try { return await within(wc.debugger.sendCommand(method, params), timeout, 'La page ne répond pas. Réessaie après son chargement.') } finally { done() }
  }

  private cdpEvent(tab: Tab, name: string, payload: any): void {
    if (name === 'Page.javascriptDialogOpening') { tab.dialog = { type: String(payload.type), message: String(payload.message ?? '').slice(0, 2000), defaultPrompt: payload.defaultPrompt }; return }
    if (name === 'Page.javascriptDialogClosed') { tab.dialog = undefined; return }
    if (name === 'Input.dragIntercepted') { tab.dragData = payload.data; return }
    if (name === 'Page.fileChooserOpened') { if (typeof payload.backendNodeId === 'number') tab.fileChooser = { backendNodeId: payload.backendNodeId, multiple: payload.mode === 'selectMultiple', at: Date.now() }; return }
    if (name !== 'Network.requestWillBeSent' && name !== 'Network.responseReceived' && name !== 'Network.loadingFailed') return
    const list = tab.network ??= []
    const id = String(payload.requestId ?? '')
    if (name === 'Network.requestWillBeSent') {
      list.push({ id, method: String(payload.request?.method ?? ''), url: redactedRequestUrl(String(payload.request?.url ?? '').slice(0, 4000)), type: payload.type, at: Date.now() })
      if (list.length > 300) list.shift()
    } else {
      let entry: NetworkEntry | undefined
      for (let i = list.length - 1; i >= 0 && !entry; i--) if (list[i].id === id) entry = list[i]
      if (!entry) return
      if (name === 'Network.responseReceived') { entry.status = payload.response?.status; entry.mimeType = payload.response?.mimeType }
      if (name === 'Network.loadingFailed') entry.failed = String(payload.errorText ?? 'failed')
    }
  }

  /**
   * The agent's isolated JavaScript world in the current top document, through CDP. Electron's own
   * executeJavaScript waits for loading to stop, which never happens on pages that keep loading
   * (challenge pages, live dashboards). One world per document, keyed by its loader id.
   */
  private async agentContext(tab: Tab, fresh: boolean): Promise<{ contextId: number; key: string }> {
    const tree = await this.cdp(tab, 'Page.getFrameTree', {}, 5000)
    const frame = tree?.frameTree?.frame
    if (!frame?.id) throw new Error(PAGE_CHANGING)
    const key = `${frame.id}:${frame.loaderId}`
    if (!fresh && tab.agentWorld?.key === key) return tab.agentWorld
    const world = await this.cdp(tab, 'Page.createIsolatedWorld', { frameId: frame.id, worldName: 'apex-agent' }, 5000)
    if (typeof world?.executionContextId !== 'number') throw new Error(PAGE_CHANGING)
    tab.agentWorld = { key, contextId: world.executionContextId }
    return tab.agentWorld
  }

  private async page<T = any>(tab: Tab, command: string, args: Record<string, unknown> = {}, doc?: string): Promise<T> {
    return (await this.pageIn<T>(tab, command, args, doc)).value
  }

  /** Run a page-agent command in the top document; with `doc`, only if that document is still the current one. */
  private async pageIn<T = any>(tab: Tab, command: string, args: Record<string, unknown> = {}, doc?: string): Promise<{ value: T; doc: string }> {
    const wc = tab.view.webContents
    if (wc.isDestroyed()) throw new Error('Onglet fermé.')
    const expression = pageCommand(command, args)
    for (let attempt = 0; attempt < 2; attempt++) {
      const { contextId, key } = await this.agentContext(tab, attempt > 0)
      if (doc && doc !== key) return { value: { error: 'stale', message: `Référence ${String(args.ref ?? '')} périmée : la page a changé depuis la dernière lecture. Relis la page avec browser_read.` } as T, doc: key }
      let reply: any
      try { reply = await this.cdp(tab, 'Runtime.evaluate', { expression, contextId, returnByValue: true }, 12000) }
      catch (error) { if (attempt === 0 && /context/i.test((error as Error).message)) continue; throw error }
      if (reply?.exceptionDetails) { if (attempt === 0) continue; throw new Error(PAGE_CHANGING) }
      const value = reply?.result?.value
      if (!value || typeof value !== 'object') throw new Error('Réponse de page invalide. Réessaie.')
      return { value: value as T, doc: key }
    }
    throw new Error(PAGE_CHANGING)
  }

  /** CSS coordinates of a ref's clickable point, or of explicit screenshot coordinates. */
  private async target(tab: Tab, args: Record<string, any>, prefix = '', purpose = 'click'): Promise<{ x: number; y: number; label?: string; covered?: string; hiddenInput?: boolean; reResolved?: boolean }> {
    const ref = args[prefix + 'ref']
    if (ref !== undefined) {
      let result = await this.pageFor(tab, refArg(ref), 'point', { ref, purpose })
      // A control inside a frame that sits below the fold: scroll the page, then measure again.
      const view = tab.refs?.get(ref)?.frame ? await this.page(tab, 'center') : undefined
      if (view && (result.y < 0 || result.y > view.height || result.x < 0 || result.x > view.width)) {
        await this.page(tab, 'scroll', { dx: 0, dy: result.y - view.height / 2 }); await pause(150)
        result = await this.pageFor(tab, ref, 'point', { ref, purpose })
      }
      // The frame cannot see what the top page draws over it (cookie bar, modal): ask the top page.
      if (view && purpose !== 'upload' && !result.covered) {
        const hit = await this.page(tab, 'hit', { x: result.x, y: result.y }).catch(() => undefined)
        // The iframe at that point must be the ref's own frame chain, not a larger iframe drawn over it.
        const rect = Array.isArray(hit?.rect) ? hit.rect.map(Number) : undefined, outer = result.outer
        const holds = rect && outer && Math.abs(rect[0] - outer.x) <= 2 && Math.abs(rect[1] - outer.y) <= 2 && Math.abs(rect[2] - outer.w) <= 2 && Math.abs(rect[3] - outer.h) <= 2
        if (hit && (hit.frame === false || (hit.frame === true && !holds))) result = { ...result, covered: String(hit.covered ?? 'un autre élément').slice(0, 160) }
      }
      return result
    }
    const x = args[prefix + 'x'], y = args[prefix + 'y']
    if (x === undefined || y === undefined) throw new Error(prefix ? `Indique ${prefix}ref, ou ${prefix}x et ${prefix}y.` : 'Indique ref, ou x et y (pixels de la dernière capture).')
    const scale = tab.shotScale ?? 1
    return { x: finite(x, 'x') / scale, y: finite(y, 'y') / scale }
  }

  /** Mouse input in page CSS pixels, converted to the widget space of a scaled emulated viewport. */
  private async pointer(tab: Tab, params: Record<string, unknown>, timeout?: number): Promise<void> {
    const scale = tab.emulation ? tab.emulationScale ?? 1 : 1
    await this.cdp(tab, 'Input.dispatchMouseEvent', { ...params, x: Number(params.x) * scale, y: Number(params.y) * scale }, timeout)
  }

  private async mouse(tab: Tab, x: number, y: number, options: { button?: string; clicks?: number; modifiers?: number } = {}): Promise<void> {
    const button = options.button ?? 'left'
    if (!['left', 'right', 'middle'].includes(button)) throw new Error('Bouton de souris invalide : left, right ou middle.')
    const clicks = Math.max(1, Math.min(3, Math.round(options.clicks ?? 1)))
    const modifiers = options.modifiers ?? 0
    const buttons = button === 'left' ? 1 : button === 'right' ? 2 : 4
    await this.pointer(tab, { type: 'mouseMoved', x, y, modifiers })
    for (let count = 1; count <= clicks; count++) {
      await this.pointer(tab, { type: 'mousePressed', x, y, button, buttons, clickCount: count, modifiers })
      await this.pointer(tab, { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: count, modifiers })
    }
  }

  private async key(tab: Tab, stroke: KeyStroke): Promise<void> {
    const base = { key: stroke.key, code: stroke.code, windowsVirtualKeyCode: stroke.keyCode, nativeVirtualKeyCode: stroke.keyCode, modifiers: stroke.modifiers }
    await this.cdp(tab, 'Input.dispatchKeyEvent', { ...base, type: stroke.text ? 'keyDown' : 'rawKeyDown', ...(stroke.text ? { text: stroke.text, unmodifiedText: stroke.text } : {}), ...(stroke.commands ? { commands: stroke.commands } : {}) })
    await this.cdp(tab, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' })
  }

  private async click(tab: Tab, args: Record<string, any>): Promise<string | undefined> {
    const point = await this.target(tab, args)
    if (point.covered && args.ref !== undefined && !args.force) {
      if (point.hiddenInput) { await this.pageFor(tab, args.ref, 'activate', { ref: args.ref }); return 'Case activée directement : elle est masquée par un style personnalisé.' }
      throw new Error(`« ${point.label || args.ref} » est recouvert par ${point.covered}. Ferme d’abord ce qui le recouvre (fenêtre, bannière), ou utilise force:true pour cliquer quand même à cet endroit.`)
    }
    await this.mouse(tab, point.x, point.y, { button: args.button, clicks: args.click_count, modifiers: modifierMask(args.modifiers) })
    return point.reResolved ? `La page avait été redessinée : ${args.ref} retrouvé par son libellé.` : undefined
  }

  private async drag(tab: Tab, args: Record<string, any>): Promise<void> {
    const from = await this.target(tab, args, 'from_')
    const to = await this.target(tab, args, 'to_')
    tab.dragData = undefined
    await this.cdp(tab, 'Input.setInterceptDrags', { enabled: true }).catch(() => undefined)
    try {
      await this.pointer(tab, { type: 'mouseMoved', x: from.x, y: from.y })
      await this.pointer(tab, { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 })
      const steps = 12
      for (let i = 1; i <= steps; i++) {
        const x = from.x + (to.x - from.x) * i / steps, y = from.y + (to.y - from.y) * i / steps
        await this.pointer(tab, { type: 'mouseMoved', x, y, button: 'left', buttons: 1 })
        if (tab.dragData) break
        await pause(16)
      }
      if (tab.dragData) {
        // Native HTML drag and drop: Chromium hands the drag to the client instead of the OS.
        const scale = tab.emulation ? tab.emulationScale ?? 1 : 1
        for (const type of ['dragEnter', 'dragOver', 'drop']) await this.cdp(tab, 'Input.dispatchDragEvent', { type, x: to.x * scale, y: to.y * scale, data: tab.dragData })
      }
      await this.pointer(tab, { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 })
    } finally {
      tab.dragData = undefined
      // Cleanup, not input: restore the user's own drag and drop even if this call was cancelled.
      const wc = tab.view.webContents
      if (!wc.isDestroyed() && wc.debugger.isAttached()) await wc.debugger.sendCommand('Input.setInterceptDrags', { enabled: false }).catch(() => undefined)
    }
  }

  private async typeText(tab: Tab, args: Record<string, any>): Promise<void> {
    const value = args.text
    if (typeof value !== 'string' || value.length > 20000) throw new Error('Texte requis (20 000 caractères maximum).')
    if (args.ref !== undefined) {
      const point = await this.target(tab, args, '', 'type')
      if (point.covered) await this.pageFor(tab, args.ref, 'focus', { ref: args.ref })
      else await this.mouse(tab, point.x, point.y)
      if (args.clear !== false) { await this.key(tab, parseKeyStroke(process.platform === 'darwin' ? 'Meta+a' : 'Control+a')); if (!value) await this.key(tab, parseKeyStroke('Backspace')) }
    }
    if (args.mode === 'keys') {
      let count = 0
      for (const character of value) {
        if (++count % 40 === 0) await this.render(tab)
        await this.key(tab, character === '\n' ? parseKeyStroke('Enter') : { key: character, code: '', keyCode: 0, text: character, modifiers: 0 })
      }
    }
    else if (value) await this.cdp(tab, 'Input.insertText', { text: value })
    if (args.submit === true) await this.key(tab, parseKeyStroke('Enter'))
  }

  private async fill(tab: Tab, args: Record<string, any>): Promise<string> {
    const ref = refArg(args.ref)
    if (args.value === undefined || (typeof args.value !== 'string' && typeof args.value !== 'boolean' && typeof args.value !== 'number')) throw new Error('Valeur requise : texte, option de liste ou true/false pour une case.')
    const result = await this.pageFor(tab, ref, 'fill', { ref, value: args.value })
    if (result.toggle) { await this.click(tab, { ref: args.ref }); return 'Case basculée par un vrai clic.' }
    return result.toggle === false ? 'La case était déjà dans cet état.' : `Valeur définie : ${result.value ?? ''}`
  }

  private async upload(tab: Tab, args: Record<string, any>): Promise<string> {
    const paths = Array.isArray(args.paths) ? args.paths : typeof args.path === 'string' ? [args.path] : []
    if (!paths.length || paths.length > 20) throw new Error('Indique paths : 1 à 20 chemins absolus de fichiers.')
    const protectedFiles = this.options.protectedFiles?.() ?? [], protectedDirs = this.options.protectedDirs?.() ?? []
    const files: string[] = []
    for (const path of paths) {
      const { refused, real } = judgeUpload(path, protectedFiles, protectedDirs)
      if (refused) throw new Error(`${refused} (${path})`)
      if (!existsSync(real) || !statSync(real).isFile()) throw new Error(`Fichier introuvable : ${path}`)
      files.push(real) // Exactly the file that was judged, not whatever the path points to later.
    }
    if (args.ref === undefined) {
      // Answer a file picker the page opened (a button that calls input.click()).
      const chooser = tab.fileChooser
      if (!chooser || Date.now() - chooser.at > 5 * 60000) throw new Error('Aucun sélecteur de fichiers ouvert : indique le ref du champ de fichier (input type=file), ou clique d’abord le bouton d’envoi de la page.')
      if (!chooser.multiple && files.length > 1) throw new Error('Ce champ n’accepte qu’un seul fichier.')
      await this.cdp(tab, 'DOM.setFileInputFiles', { files, backendNodeId: chooser.backendNodeId })
      tab.fileChooser = undefined
      return `${files.length} fichier(s) joint(s) au sélecteur ouvert par la page.`
    }
    if (typeof args.ref !== 'string' || !REF.test(args.ref)) throw new Error('Utilise le ref d’un champ de fichier issu du dernier browser_read.')
    if (tab.refs?.get(args.ref)?.frame) throw new Error('Ce champ de fichier est dans un cadre d’un autre site : l’envoi direct n’y est pas pris en charge.')
    await this.target(tab, args, '', 'upload')
    const handle = await this.cdp(tab, 'Runtime.evaluate', { expression: mainWorldElement(args.ref), returnByValue: false })
    const objectId = handle?.result?.objectId
    if (!objectId || handle.result.subtype === 'null') throw new Error('Champ de fichier introuvable : relis la page.')
    try {
      const kind = await this.cdp(tab, 'Runtime.callFunctionOn', { objectId, functionDeclaration: 'function(){return this.tagName==="INPUT"&&this.type==="file"}', returnByValue: true })
      if (kind?.result?.value !== true) throw new Error('Cet élément n’est pas un champ de fichier (input type=file).')
      await this.cdp(tab, 'DOM.setFileInputFiles', { files, objectId })
    } finally { await this.cdp(tab, 'Runtime.releaseObject', { objectId }).catch(() => undefined) }
    return `${files.length} fichier(s) joint(s).`
  }

  /** The tab and the windows whose documents it can reach, or be reached from. */
  private linked(tab: Tab): Tab[] { return (this.tabs.get(tab.sessionId) ?? []).filter((other) => other.group === tab.group && !other.view.webContents.isDestroyed()) }
  private consoleSilent(tab: Tab): boolean { return this.linked(tab).some((other) => !!other.vaultSites) }
  private frameSites(tab: Tab): string[] {
    const wc = tab.view.webContents
    return [wc.getURL(), ...(wc.mainFrame?.framesInSubtree ?? []).filter((frame) => !frame.isDestroyed()).map((frame) => frame.url)].map(browserSite)
  }
  /** An agent script reaches every document of its site in linked windows. A blank document has the site of whoever opened it. */
  private markScripted(tab: Tab): void {
    const own = browserSite(tab.view.webContents.getURL()), linked = this.linked(tab)
    const sites = own ? [own] : linked.flatMap((other) => this.frameSites(other)).filter(Boolean)
    for (const other of linked) {
      const present = other === tab ? sites : this.frameSites(other)
      for (const site of sites) if (present.includes(site) || present.includes('')) other.scripted.add(site)
    }
  }
  /** A new document starts clean, unless a script still alive in a linked window of its site can reach it. */
  private newDocument(tab: Tab, url: string, mainFrame: boolean): void {
    const site = browserSite(url)
    if (mainFrame) {
      if (!tab.prepared) tab.scripted.clear()
      if (site) tab.prepared = false
      if (tab.vaultSites && !tab.vaultSites.has(site)) tab.vaultSites = undefined
    }
    if (site && this.linked(tab).some((other) => other !== tab && other.scripted.has(site))) tab.scripted.add(site)
  }
  private refuseScripted(tab: Tab, url: string): void {
    const site = browserSite(url)
    if (!tab.scripted.has(site)) return
    const others = this.linked(tab).filter((other) => other !== tab && other.scripted.has(site)).map((other) => other.id)
    throw new Error(`Remplissage refusé : un script (browser_evaluate) a été exécuté sur cette page, il pourrait lire le mot de passe. ${others.length ? `Ferme d’abord les onglets liés à cette page où il est encore actif (${others.join(', ')}). ` : ''}Recharge la page (browser_navigate action:reload), puis remplis avant tout script.`)
  }
  /**
   * Announce a vault secret before it is sent: scripts wait, the console goes silent. The returned function
   * records what was really filled; without it (lost answer) the secret counts as present.
   */
  private startSecretFill(tab: Tab, doc: string, urls: string[]): (filled: { password: boolean; totp: boolean }) => void {
    const before = { doc: tab.vaultSecretDoc, sites: tab.vaultSites }
    tab.vaultSecretDoc = doc
    const sites = tab.vaultSites = new Set([...(before.sites ?? []), ...urls.map(browserSite)])
    return ({ password, totp }) => {
      if (!password && tab.vaultSecretDoc === doc) tab.vaultSecretDoc = before.doc
      if (!password && !totp && tab.vaultSites === sites) tab.vaultSites = before.sites
    }
  }

  private async evaluate(tab: Tab, args: Record<string, any>): Promise<string> {
    const { group } = tab, fills = group.fills, site = browserSite(tab.view.webContents.getURL())
    if (group.filling) throw new Error(VAULT_FILLING)
    for (const holder of this.linked(tab)) {
      const secret = holder.vaultSecretDoc
      if (!secret || holder !== tab && site && !holder.vaultSites?.has(site)) continue
      if (secret === 'cross-frame') {
        throw new Error('browser_evaluate est bloqué tant qu’un mot de passe injecté par le coffre est présent sur cette page. Soumets d’abord le formulaire.')
      }
      const guard = await this.pageIn<{ present?: boolean }>(holder, 'vaultGuard', {}).catch(() => ({ value: { present: true }, doc: secret }))
      if (guard.doc === secret && guard.value?.present !== false) {
        throw new Error('browser_evaluate est bloqué tant qu’un mot de passe injecté par le coffre est présent dans le DOM. Soumets d’abord le formulaire de connexion.')
      }
      if (group.fills === fills) holder.vaultSecretDoc = undefined
    }
    if (group.fills !== fills) throw new Error(VAULT_FILLING)
    const expression = args.expression ?? args.code
    if (typeof expression !== 'string' || !expression.trim() || expression.length > 50000) throw new Error('Expression JavaScript requise.')
    const timeout = Math.max(1000, Math.min(30000, Number(args.timeout_ms) || 10000))
    // Marked on both sides: a navigation already under way can put the script in the next document.
    this.markScripted(tab)
    const result = await this.cdp(tab, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: false, replMode: true }, timeout).finally(() => { if (!tab.view.webContents.isDestroyed()) this.markScripted(tab) })
    if (result?.exceptionDetails) throw new Error(`Erreur JavaScript : ${String(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'erreur').slice(0, 1500)}`)
    const value = result?.result?.value
    const out = value === undefined ? String(result?.result?.description ?? 'undefined') : typeof value === 'string' ? value : JSON.stringify(value, null, 1)
    return out.length > 30000 ? out.slice(0, 30000) + '\n… (tronqué)' : out
  }

  /**
   * Blind credential injection for both the local Browser UI and agent MCP calls.
   * Verifies strict HTTPS/localhost origin match on the live tab or target cross-origin frame before decrypting.
   * Never returns secrets in any result or error message.
   */
  async fillVaultEntry(
    sessionId: string,
    entryId: string,
    options: { tabId?: string; fields?: VaultFillField[]; usernameRef?: string; passwordRef?: string; totpRef?: string; submit?: boolean } = {}
  ): Promise<VaultFillResult> {
    const vault = this.options.vault
    if (!vault) throw new Error('Coffre de mots de passe indisponible.')
    if (typeof entryId !== 'string' || !entryId) throw new Error('entry_id requis.')
    const tab = this.tab(sessionId, options.tabId), { group } = tab
    group.fills++; group.filling++
    try { return await this.fillVaultTab(vault, tab, entryId, options) } finally { group.filling-- }
  }
  private async fillVaultTab(vault: PasswordVault, tab: Tab, entryId: string, options: NonNullable<Parameters<BrowserController['fillVaultEntry']>[2]>): Promise<VaultFillResult> {
    const wc = tab.view.webContents
    if (wc.isDestroyed()) throw new Error('Onglet fermé.')
    await this.render(tab)

    const validFields = new Set<VaultFillField>(['username', 'password', 'totp'])
    if (options.fields !== undefined) {
      if (!Array.isArray(options.fields) || !options.fields.length || options.fields.some(f => !validFields.has(f))) {
        throw new Error('fields doit contenir username, password et/ou totp.')
      }
    }
    const usernameRef = options.usernameRef !== undefined ? refArg(options.usernameRef) : undefined
    const passwordRef = options.passwordRef !== undefined ? refArg(options.passwordRef) : undefined
    const totpRef = options.totpRef !== undefined ? refArg(options.totpRef) : undefined
    const explicitRefs = [usernameRef, passwordRef, totpRef].filter((r): r is string => !!r)
    const wantUsername = options.fields ? options.fields.includes('username') : (!explicitRefs.length || !!usernameRef)
    const wantPassword = options.fields ? options.fields.includes('password') : (!explicitRefs.length || !!passwordRef)
    const wantTotp = options.fields ? options.fields.includes('totp') : (!explicitRefs.length || !!totpRef)
    const wantSecret = wantPassword || wantTotp

    const runInFrame = async (
      placed: PlacedFrame,
      refs: { username?: string; password?: string; totp?: string }
    ): Promise<VaultFillResult> => {
      if (wantSecret) this.refuseScripted(tab, placed.frame.url)
      const resolved = vault.resolveForUrl(entryId, placed.frame.url)
      const origin = vaultTargetOrigin(placed.frame.url)?.origin ?? placed.frame.origin
      this.checkCall()
      const payload = {
        wantUsername: wantUsername && !!resolved.username,
        wantPassword: wantPassword && !!resolved.password,
        wantTotp: wantTotp && !!resolved.totpCode,
        ...(wantUsername && resolved.username ? { username: resolved.username } : {}),
        ...(wantPassword && resolved.password ? { password: resolved.password } : {}),
        ...(wantTotp && resolved.totpCode ? { totp: resolved.totpCode } : {}),
        ...(refs.username ? { usernameRef: refs.username } : {}),
        ...(refs.password ? { passwordRef: refs.password } : {}),
        ...(refs.totp ? { totpRef: refs.totp } : {}),
        submit: options.submit === true
      }
      const settle = payload.wantPassword || payload.wantTotp ? this.startSecretFill(tab, 'cross-frame', [wc.getURL(), placed.frame.url]) : undefined
      const res: any = await within(
        placed.frame.executeJavaScript(pageCommand('vaultFill', payload)),
        10000,
        'Le cadre ne répond pas.'
      )
      if (!res || typeof res !== 'object') throw new Error('Réponse de remplissage invalide.')
      settle?.({ password: !!res.hasPasswordFilled, totp: Array.isArray(res.filled) && res.filled.includes('totp') })
      if (res.error) throw new Error(String(res.message ?? 'Remplissage refusé dans le cadre.').slice(0, 300))
      const filled = Array.isArray(res.filled) ? res.filled.filter((f: unknown): f is VaultFillField => validFields.has(f as VaultFillField)) : []
      let submitted = false
      if (options.submit === true && filled.length > 0) {
        if (res.submitPoint && Number.isFinite(res.submitPoint.x) && Number.isFinite(res.submitPoint.y)) {
          await this.mouse(tab, Number(res.submitPoint.x) + placed.ox, Number(res.submitPoint.y) + placed.oy)
          submitted = true
        } else {
          await this.key(tab, parseKeyStroke('Enter'))
          submitted = true
        }
      }
      return {
        entryId: resolved.entry.id,
        label: resolved.entry.label,
        origin,
        filled,
        submitted,
        ...(filled.length ? {} : { note: 'Aucun champ de connexion correspondant trouvé dans ce cadre.' })
      }
    }

    // Cross-origin frame explicit ref path.
    const descriptors = explicitRefs.map(r => {
      const d = tab.refs?.get(r)
      if (!d) throw new Error(`Référence ${r} inconnue sur cet onglet : relis la page avec browser_read.`)
      return { ref: r, descriptor: d }
    })
    const frameDescs = descriptors.filter(d => !!d.descriptor.frame)
    if (frameDescs.length) {
      if (frameDescs.length !== descriptors.length) {
        throw new Error('Ne mélange pas des références de page (eN) et de cadre externe (fN) dans le même appel.')
      }
      const owner = frameDescs[0].descriptor.frame!
      if (frameDescs.some(d => d.descriptor.frame!.processId !== owner.processId || d.descriptor.frame!.routingId !== owner.routingId)) {
        throw new Error('Toutes les références fN doivent appartenir au même cadre.')
      }
      const placed = (await this.crossFrames(tab)).find(entry => entry.frame.processId === owner.processId && entry.frame.routingId === owner.routingId)
      if (!placed || placed.frame.url !== frameDescs[0].descriptor.frameUrl) {
        throw new Error('Le cadre de connexion a changé ou n’est plus visible : relis la page avec browser_read.')
      }
      const localOf = (r?: string) => r ? tab.refs?.get(r)?.local : undefined
      return runInFrame(placed, { username: localOf(usernameRef), password: localOf(passwordRef), totp: localOf(totpRef) })
    }

    // Top-document path (with automatic fallback to a matching cross-origin frame when no explicit refs were passed).
    const summary = vault.getSummary(entryId)
    if (!summary) throw new Error('Entrée introuvable dans le coffre.')
    // The address is read after the document's identity, and only that document can be filled.
    const { key } = await this.agentContext(tab, false)
    const pageUrl = wc.getURL()
    const topMatches = vaultEntryMatchesUrl(summary, pageUrl)

    if (!topMatches) {
      if (!explicitRefs.length) {
        const matchingFrame = (await this.crossFrames(tab).catch(() => [] as PlacedFrame[])).find(entry => vaultEntryMatchesUrl(summary, entry.frame.url))
        if (matchingFrame) return runInFrame(matchingFrame, {})
      }
      // Call resolveForUrl so the exact canonical refusal error is thrown.
      vault.resolveForUrl(entryId, pageUrl)
    }

    if (wantSecret) this.refuseScripted(tab, pageUrl)
    const resolved = vault.resolveForUrl(entryId, pageUrl)
    const origin = vaultTargetOrigin(pageUrl)?.origin ?? pageUrl
    const payload = {
      wantUsername: wantUsername && !!resolved.username,
      wantPassword: wantPassword && !!resolved.password,
      wantTotp: wantTotp && !!resolved.totpCode,
      ...(wantUsername && resolved.username ? { username: resolved.username } : {}),
      ...(wantPassword && resolved.password ? { password: resolved.password } : {}),
      ...(wantTotp && resolved.totpCode ? { totp: resolved.totpCode } : {}),
      ...(usernameRef ? { usernameRef } : {}),
      ...(passwordRef ? { passwordRef } : {}),
      ...(totpRef ? { totpRef } : {}),
      submit: options.submit === true
    }
    const settle = payload.wantPassword || payload.wantTotp ? this.startSecretFill(tab, key, [pageUrl]) : undefined
    const { value: res, doc } = await this.pageIn<any>(tab, 'vaultFill', payload, key)
    settle?.({ password: !!res.hasPasswordFilled, totp: Array.isArray(res.filled) && res.filled.includes('totp') })
    if (doc !== key) throw new Error(PAGE_CHANGING)
    if (res.error) throw new Error(String(res.message ?? 'Remplissage impossible.'))
    const filled = Array.isArray(res.filled) ? res.filled.filter((f: unknown): f is VaultFillField => validFields.has(f as VaultFillField)) : []

    if (!filled.length && !explicitRefs.length) {
      const matchingFrame = (await this.crossFrames(tab).catch(() => [] as PlacedFrame[])).find(entry => vaultEntryMatchesUrl(summary, entry.frame.url))
      if (matchingFrame) return runInFrame(matchingFrame, {})
    }

    let submitted = false
    if (options.submit === true && filled.length > 0) {
      if (res.submitPoint && Number.isFinite(res.submitPoint.x) && Number.isFinite(res.submitPoint.y)) {
        await this.mouse(tab, Number(res.submitPoint.x), Number(res.submitPoint.y))
        submitted = true
      } else {
        await this.key(tab, parseKeyStroke('Enter'))
        submitted = true
      }
    }
    return {
      entryId: resolved.entry.id,
      label: resolved.entry.label,
      origin,
      filled,
      submitted,
      ...(filled.length ? {} : { note: 'Aucun champ de connexion visible détecté sur cette page. Passe username_ref / password_ref / totp_ref depuis browser_read si besoin.' })
    }
  }

  private async waitFor(tab: Tab, args: Record<string, any>): Promise<string> {
    const timeout = Math.max(0, Math.min(30000, Number(args.timeout_ms) || 10000))
    if (args.text === undefined && args.selector === undefined && args.gone === undefined && args.load !== true) {
      const ms = Math.max(0, Math.min(30000, Number(args.ms) || 1000)); await pause(ms); return `Attendu ${ms} ms.`
    }
    const started = Date.now()
    while (Date.now() - started <= timeout) {
      this.authorizedTab(tab)
      this.checkCall()
      await this.render(tab)
      const loading = tab.view.webContents.isLoading()
      if (args.load === true && !loading && args.text === undefined && args.selector === undefined && args.gone === undefined) return 'Page chargée.'
      if (!(args.load === true && loading)) {
        const result = await this.page(tab, 'wait', { text: args.text, selector: args.selector, gone: args.gone }).catch(() => ({ done: false }))
        if (result.error) throw new Error(result.message)
        if (result.done) return 'Condition remplie.'
      }
      await pause(250)
    }
    throw new Error(`Condition non remplie après ${timeout} ms.`)
  }
  private authorizedTab(tab: Tab): void { if (this.disposed || tab.view.webContents.isDestroyed()) throw new Error('Onglet fermé.') }

  private async viewport(tab: Tab, args: Record<string, any>): Promise<string> {
    if (args.reset === true || args.preset === 'reset') { tab.emulation = undefined; await this.cdp(tab, 'Emulation.clearDeviceMetricsOverride'); return 'Taille d’affichage d’origine.' }
    const presets: Record<string, { width: number; height: number }> = { desktop: { width: 1440, height: 900 }, laptop: { width: 1280, height: 800 }, tablet: { width: 820, height: 1180 }, mobile: { width: 390, height: 844 } }
    const chosen = typeof args.preset === 'string' ? presets[args.preset] : undefined
    if (args.preset !== undefined && !chosen) throw new Error('Préréglage inconnu : desktop, laptop, tablet, mobile ou reset.')
    const width = Math.round(chosen?.width ?? finite(args.width, 'width')), height = Math.round(chosen?.height ?? finite(args.height ?? 900, 'height'))
    if (width < 320 || width > 3840 || height < 320 || height > 2400) throw new Error('Taille invalide : largeur 320 à 3840, hauteur 320 à 2400.')
    tab.emulation = { width, height }
    await this.cdp(tab, 'Runtime.evaluate', { expression: '1', returnByValue: true })
    await this.applyEmulation(tab)
    return `Page affichée en ${width}×${height}${tab.view.getBounds().width < width ? ', réduite pour tenir dans le panneau' : ''}.`
  }

  async tool(name: string, args: Record<string, any>,signal?:AbortSignal,valid:()=>boolean=()=>true,caller:BrowserCaller={}): Promise<{ content: any[]; isError?: boolean }> {
    const authorized=()=>{if(this.disposed || signal?.aborted || !valid())throw new Error('Appel navigateur annulé ou autorisation expirée.')}
    authorized()
    const refused=restrictedBrowserTool(name,caller)
    if(refused)throw new Error(refused)
    // Each call carries its own authorization through its async work: a cancelled call can never
    // send input under the check of a later call on the same tab.
    const call = { check: authorized }
    return this.calls.run(call, () => this.runTool(name, args, call, authorized))
  }

  private isDisplayed(tab: Tab): boolean { for (const shown of this.displayed.values()) if (shown === tab) return true; return false }

  private async runTool(name: string, args: Record<string, any>, call: { check: () => void }, authorized: () => void): Promise<{ content: any[]; isError?: boolean }> {
    const sid = args.conversation_id
    if (typeof sid !== 'string' || !sid || sid.length > 180) throw new Error('conversation_id est requis : utilise l’identifiant Relais fourni dans les instructions de la session.')
    const text = (value: unknown) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] })
    if (name === 'browser_tabs') {
      if (args.action === 'new') await this.action(sid, { kind: 'new', url: args.url })
      if (args.action === 'activate' || args.action === 'close') await this.action(sid, { kind: args.action, tabId: args.tab_id })
      return text(this.state(sid))
    }
    if (name === 'browser_vault_list') {
      const vault = this.options.vault
      if (!vault) throw new Error('Coffre de mots de passe indisponible.')
      const existingTab = (this.tabs.get(sid) ?? []).find(t => t.id === (args.tab_id ?? this.selected.get(sid)) && !t.view.webContents.isDestroyed())
      const currentUrl = existingTab?.view.webContents.getURL()
      const frameUrls = existingTab
        ? [currentUrl, ...((existingTab.view.webContents.mainFrame?.framesInSubtree ?? []).filter(f => !f.isDestroyed()).map(f => f.url))].filter((u): u is string => typeof u === 'string' && !!u)
        : []
      const seenMatch = new Set<string>()
      const matches = frameUrls.flatMap(u => vault.matchingUrl(u)).filter(entry => {
        if (seenMatch.has(entry.id)) return false
        seenMatch.add(entry.id)
        return true
      })
      const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined
      const showAll = args.all === true || !!query || !currentUrl
      return text({
        ...(currentUrl ? { currentUrl } : {}),
        matches,
        ...(showAll ? { entries: vault.list(query) } : { totalEntries: vault.list().length }),
        note: 'Metadata only: passwords and 2FA seeds never leave Apex. Use browser_vault_fill with entry_id to sign in directly on a matching HTTPS (or localhost) page. To save a new account you create (generate:true) or a login the user already gave you (vault_password, optional notes and totp_secret), call browser_vault_save directly without a pop-up. If no entry covers this site but one is the same account under another address, or shares its password, call browser_vault_request with its entry_id: the user only clicks once.'
      })
    }
    let navigated: Tab | undefined, watch: ReturnType<BrowserController['watchNavigation']> | undefined
    try {
      if (name === 'browser_navigate') {
        if (['back', 'forward', 'reload'].includes(args.action)) {
          // The tab the agent names, not whichever tab the user has selected.
          navigated = this.tab(sid, args.tab_id)
          const history = navigated.view.webContents
          watch = this.watchNavigation(history)
          navigated.error = undefined
          if (args.action === 'back' && history.navigationHistory.canGoBack()) history.navigationHistory.goBack()
          else if (args.action === 'forward' && history.navigationHistory.canGoForward()) history.navigationHistory.goForward()
          else if (args.action === 'reload') history.reload()
          this.update(sid)
        } else { const url = browserUrl(args.url); navigated = this.tab(sid, args.tab_id, true); await this.action(sid, { kind: 'navigate', url, tabId: navigated.id }) }
      }
      const tab = navigated ?? this.tab(sid, args.tab_id)
      const wc = tab.view.webContents
      const live = () => { authorized(); if (wc.isDestroyed()) throw new Error('Onglet fermé.') }
      call.check = live
      if (name === 'browser_console') return text(this.consoleSilent(tab) ? 'Console masquée : le coffre a rempli un secret sur ce site. Elle revient quand l’onglet rempli quitte ce site (ouvre une autre adresse, puis reviens).' : tab.logs.join('\n') || 'Aucun message console')
      if (name === 'browser_network') {
        await this.render(tab); await this.cdp(tab, 'Runtime.evaluate', { expression: '1', returnByValue: true }).catch(() => undefined)
        if (args.clear === true) tab.network = []
        const filter = typeof args.filter === 'string' ? args.filter.toLowerCase() : ''
        const limit = Math.max(1, Math.min(200, Number(args.limit) || 60))
        const list = (tab.network ?? []).filter((entry) => !filter || entry.url.toLowerCase().includes(filter) || entry.method.toLowerCase() === filter)
        return text(list.length ? { requests: list.slice(-limit).map(({ id: _id, ...entry }) => entry), note: 'Requêtes observées depuis la première action de l’agent sur cet onglet. Recharge la page pour tout capturer.' } : 'Aucune requête observée depuis la première action de l’agent sur cet onglet. Recharge la page (browser_navigate action:reload) pour les capturer.')
      }
      live()
      await this.render(tab)
      // A file picker opened by an agent click on a tab the user does not see is answered with browser_upload.
      if (!this.isDisplayed(tab)) await this.interceptFiles(tab, true)
      live()
      watch ??= this.watchNavigation(wc)
      if (name === 'browser_dialog') {
        if (!tab.dialog) return text('Aucune boîte de dialogue ouverte.')
        await this.cdp(tab, 'Page.handleJavaScriptDialog', { accept: args.accept !== false, ...(typeof args.text === 'string' ? { promptText: args.text } : {}) })
        tab.dialog = undefined
      }
      if (tab.dialog && !['browser_dialog', 'browser_screenshot'].includes(name)) throw new Error(`Une boîte de dialogue de la page attend une réponse (${tab.dialog.type} : « ${tab.dialog.message.slice(0, 300)} »). Utilise browser_dialog avec accept:true ou false.`)
      if (name === 'browser_screenshot') {
        const shot = (params: Record<string, unknown>, ms: number) => this.cdp(tab, 'Page.captureScreenshot', params, ms).then((capture) => capture?.data ? nativeImage.createFromBuffer(Buffer.from(capture.data, 'base64')) : undefined, () => undefined)
        let image
        // An emulated viewport can be larger than the panel: capture the page surface, not the panel.
        if (tab.emulation) image = await shot({ format: 'png' }, 8000)
        // The first capture after a surface becomes visible can fail; alternate both capture paths briefly.
        for (let attempt = 0; attempt < 3 && (!image || image.isEmpty()); attempt++) {
          try { image = await within(wc.capturePage(undefined, { stayHidden: true, stayAwake: true }), 5000, 'capture') } catch { image = undefined }
          if (image && !image.isEmpty()) break
          await pause(400); live()
          image = await shot({ format: 'png', fromSurface: true }, 6000)
          if (!image || image.isEmpty()) { await pause(400); live() }
        }
        if (!image || image.isEmpty()) throw new Error(wc.isLoading() ? 'La page charge encore et n’a rien affiché (une ressource bloque peut-être l’affichage). browser_read fonctionne déjà ; réessaie la capture dans quelques secondes.' : 'La page n’a pas encore de rendu. Réessaie dans un instant.')
        live()
        const view = await this.page(tab, 'center').catch(() => undefined)
        const cssWidth = Number(view?.width) > 0 ? Number(view.width) : image.getSize().width
        const width = Math.max(1, Math.round(Math.min(cssWidth, 1440)))
        const resized = image.getSize().width !== width ? image.resize({ width, quality: 'good' }) : image
        tab.shotScale = width / cssWidth
        const size = resized.getSize()
        const note = `Capture ${size.width}×${size.height}. Les coordonnées x/y de browser_click, browser_hover, browser_drag et browser_scroll sont les pixels de cette image${tab.shotScale === 1 ? ' (= pixels CSS de la page)' : ` (échelle ${tab.shotScale.toFixed(3)} par pixel CSS)`}.${tab.dialog ? ` Boîte de dialogue ouverte : ${tab.dialog.message.slice(0, 200)}` : ''}`
        return { content: [{ type: 'text', text: `${wc.getTitle()}\n${wc.getURL()}\n${note}` }, { type: 'image', mimeType: 'image/png', data: resized.toPNG().toString('base64') }] }
      }
      let note: string | undefined
      if (name === 'browser_click') note = await this.click(tab, args)
      else if (name === 'browser_hover') { const point = await this.target(tab, args); await this.pointer(tab, { type: 'mouseMoved', x: point.x, y: point.y }) }
      else if (name === 'browser_drag') await this.drag(tab, args)
      else if (name === 'browser_type') await this.typeText(tab, args)
      else if (name === 'browser_fill') note = await this.fill(tab, args)
      else if (name === 'browser_vault_fill') {
        const result = await this.fillVaultEntry(sid, String(args.entry_id ?? ''), {
          tabId: tab.id,
          fields: Array.isArray(args.fields) ? args.fields : undefined,
          usernameRef: args.username_ref,
          passwordRef: args.password_ref,
          totpRef: args.totp_ref,
          submit: args.submit === true
        })
        note = result.filled.length
          ? `Identifiants « ${result.label} » injectés (${result.filled.join(', ')}) sur ${result.origin}${result.submitted ? ' et formulaire envoyé' : ''}.`
          : (result.note ?? 'Aucun champ rempli.')
      }
      else if (name === 'browser_upload') note = await this.upload(tab, args)
      else if (name === 'browser_key') {
        const stroke = parseKeyStroke(args.key)
        const repeat = Math.max(1, Math.min(50, Math.round(Number(args.repeat) || 1)))
        for (let i = 0; i < repeat; i++) await this.key(tab, stroke)
      } else if (name === 'browser_scroll') {
        const dy = Math.max(-5000, Math.min(5000, Number(args.delta_y ?? (args.ref === undefined ? 600 : 0)) || 0)), dx = Math.max(-5000, Math.min(5000, Number(args.delta_x) || 0))
        if (args.ref !== undefined) await this.pageFor(tab, args.ref, 'scroll', { ref: args.ref })
        else {
          const scale = tab.shotScale ?? 1
          const at = args.x !== undefined && args.y !== undefined ? { x: finite(args.x, 'x') / scale, y: finite(args.y, 'y') / scale } : await this.page(tab, 'center')
          try { await this.pointer(tab, { type: 'mouseWheel', x: at.x, y: at.y, deltaX: dx, deltaY: dy }, 4000) }
          catch { live(); const result = await this.page(tab, 'scroll', { x: at.x, y: at.y, dx, dy }); if (result.error) throw new Error(result.message) }
        }
      } else if (name === 'browser_evaluate') { const value = await this.evaluate(tab, args); return text(value) }
      else if (name === 'browser_wait') note = await this.waitFor(tab, args)
      else if (name === 'browser_viewport') note = await this.viewport(tab, args)
      else if (!['browser_read', 'browser_navigate', 'browser_dialog'].includes(name)) throw new Error('Outil navigateur inconnu')
      if (!['browser_read', 'browser_wait'].includes(name)) await pause(300)
      // An action that started loading another document: read the new page, not the old one.
      if (watch.started() && !watch.settled()) await watch.ready(10000)
      live()
      return text(await this.readPage(tab, args, name !== 'browser_read', note, watch.started() && !watch.settled()))
    } finally { watch?.dispose() }
  }

  /** The page model returned after every action: top document refs plus app-assigned refs of cross-origin frames. */
  private async readPage(tab: Tab, args: Record<string, any>, action: boolean, note: string | undefined, navigating: boolean): Promise<Record<string, unknown>> {
    const wc = tab.view.webContents
    const query = typeof args.query === 'string' ? args.query.slice(0, 200) : undefined
    const { value: page, doc } = await this.pageIn<any>(tab, 'read', { firstRef: tab.nextRef ?? 1, query, limit: action ? 120 : Number(args.limit) || 200, textOffset: Math.max(0, Number(args.text_offset) || 0), textLength: action ? 12000 : 22000 })
    if (page.error) throw new Error(page.message)
    const refs = tab.refs ??= new Map(), ambiguous = new Set<string>(Array.isArray(page.ambiguousRefs) ? page.ambiguousRefs : []), rows: Record<string, string> = page.rowOf && typeof page.rowOf === 'object' ? page.rowOf : {}
    // Re-inserting keeps refs the page still shows at the young end of the bounded map.
    for (const element of page.elements ?? []) { refs.delete(element.ref); refs.set(element.ref, { tag: element.tag, role: element.role, label: element.label, context: element.context, row: typeof rows[element.ref] === 'string' ? rows[element.ref] : undefined, doc, unique: !ambiguous.has(element.ref) }) }
    tab.nextRef = Math.max(tab.nextRef ?? 1, Number(page.nextRef) || 1)
    // Controls inside cross-origin frames (Stripe fields, sign-in widgets), placed in page coordinates.
    // The frame computes its own list in its main world, so only a validated, clipped subset is kept
    // and the refs given to the agent (fN) are assigned here.
    const framed: any[] = []
    const vw = page.viewport?.width ?? 0, vh = page.viewport?.height ?? 0
    const clean = (value: unknown, size: number) => typeof value === 'string' && value ? value.slice(0, size) : undefined
    for (const { frame, ox, oy, clip } of await this.crossFrames(tab).catch(() => [] as PlacedFrame[])) {
      const key = `${frame.processId}:${frame.routingId}`
      const counters = tab.frameNext ??= new Map(), first = counters.get(key) ?? 1
      const inner: any = await within(frame.executeJavaScript(pageCommand('read', { firstRef: first, query, limit: 60, textLength: 0 })), 5000, 'frame').catch(() => undefined)
      if (!inner || typeof inner !== 'object' || !Array.isArray(inner.elements)) continue
      const repeated = new Set<string>(Array.isArray(inner.ambiguousRefs) ? inner.ambiguousRefs.filter((ref: unknown) => typeof ref === 'string').slice(0, 400) : [])
      const innerRows: Record<string, unknown> = inner.rowOf && typeof inner.rowOf === 'object' ? inner.rowOf : {}
      const reported = Number(inner.nextRef)
      if (Number.isSafeInteger(reported) && reported > first && reported < first + 10000) counters.set(key, reported)
      for (const element of inner.elements.slice(0, 60)) {
        if (!element || typeof element.ref !== 'string' || !/^e\d{1,12}$/.test(element.ref) || !Array.isArray(element.box) || element.box.length !== 4 || !element.box.every((n: unknown) => Number.isFinite(n))) continue
        const [bx, by, bw, bh] = element.box as number[]
        const x0 = Math.max(clip.x0, ox + bx), y0 = Math.max(clip.y0, oy + by), x1 = Math.min(clip.x1, ox + bx + bw), y1 = Math.min(clip.y1, oy + by + bh)
        if (x1 - x0 < 1 || y1 - y0 < 1) continue // Nothing of it shows inside its frame.
        const frameRefs = tab.frameRefs ??= new Map(), identity = `${key}|${frame.url}|${element.ref}`
        let ref = frameRefs.get(identity)
        if (!ref) { tab.nextFrameRef = (tab.nextFrameRef ?? 0) + 1; ref = `f${tab.nextFrameRef}` }
        frameRefs.delete(identity); frameRefs.set(identity, ref)
        const box = [Math.round(x0), Math.round(y0), Math.round(x1 - x0), Math.round(y1 - y0)]
        const entry: Record<string, unknown> = { ref, tag: clean(element.tag, 20) ?? 'element', role: clean(element.role, 30), type: clean(element.type, 20), label: clean(element.label, 160), context: clean(element.context, 160), value: clean(element.value, 200) ? '<redacted: cross-origin frame>' : undefined, box, inViewport: box[0] < vw && box[1] < vh && box[0] + box[2] > 0 && box[1] + box[3] > 0, frame: frame.origin }
        for (const flag of ['checked', 'disabled', 'expanded', 'selected', 'pressed']) if (typeof element[flag] === 'boolean') entry[flag] = element[flag]
        for (const field of Object.keys(entry)) if (entry[field] === undefined) delete entry[field]
        framed.push(entry)
        refs.delete(ref); refs.set(ref, { tag: String(entry.tag), role: entry.role as string | undefined, label: entry.label as string | undefined, context: entry.context as string | undefined, frame: { processId: frame.processId, routingId: frame.routingId }, frameUrl: frame.url, local: element.ref, row: typeof innerRows[element.ref] === 'string' ? String(innerRows[element.ref]).slice(0, 160) : undefined, unique: !repeated.has(element.ref) })
      }
    }
    if (framed.length) {
      const all = [...page.elements, ...framed], limit = action ? 120 : Math.max(1, Math.min(400, Number(args.limit) || 200))
      page.elements = [...all.filter((element) => element.inViewport), ...all.filter((element) => !element.inViewport)].slice(0, limit)
    }
    while (refs.size > 3000) refs.delete(refs.keys().next().value!)
    while ((tab.frameRefs?.size ?? 0) > 3000) tab.frameRefs!.delete(tab.frameRefs!.keys().next().value!)
    this.checkCall()
    const { nextRef: _next, ambiguousRefs: _ambiguous, rowOf: _rows, ...visible } = page
    return {
      tab_id: tab.id, loading: wc.isLoading(),
      ...(navigating ? { navigation: 'Une nouvelle page est en cours de chargement : relis-la dans un instant (browser_wait load:true).' } : {}),
      ...(tab.fileChooser ? { fileChooser: 'La page a ouvert un sélecteur de fichiers : réponds avec browser_upload et paths, sans ref.' } : {}),
      ...(note ? { note } : {}), ...(tab.dialog ? { dialog: tab.dialog } : {}), ...(tab.emulation ? { emulatedViewport: tab.emulation } : {}), ...visible
    }
  }

  dispose(): void {
    this.disposed = true
    this.editing.dispose()
    this.downloads.dispose()
    for(const id of this.observedWindows.keys())this.unobserveWindow(id)
    this.viewports.clear();this.displayed.clear();this.controls.clear();this.activeSessions.clear();this.viewportLeases.clear()
    for (const list of this.tabs.values()) for (const tab of list) {clearTimeout(tab.renderTimer);if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close()}
    this.tabs.clear()
    if (this.parking && !this.parking.isDestroyed()) this.parking.destroy()
  }

  closeConversation(id: string): void {
    this.downloads.forget(id)
    for (const tab of [...(this.tabs.get(id) ?? [])]) if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close({waitForBeforeUnload: false})
    this.tabs.delete(id); this.selected.delete(id)
    this.saved?.set(id,{urls:[],active:0});this.restored.delete(id)
  }
}
