import {beforeEach,expect,it,vi} from 'vitest'

const fixtures=vi.hoisted(()=>({views:[] as any[],next:1,identity:false,native:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Apex/0.5.126 Chrome/156.0.8078.80 Electron/45.2.3 Safari/537.36'}))
vi.mock('electron',async()=>{
  const {EventEmitter}=await import('node:events')
  class Contents extends EventEmitter {
    id=fixtures.next++;url='about:blank';zoom=1;dead=false
    session=Object.assign(new EventEmitter(),{setPermissionRequestHandler:vi.fn(),setPermissionCheckHandler:vi.fn()},fixtures.identity?{agent:fixtures.native,getUserAgent(){return this.agent},setUserAgent:vi.fn(function(this:{agent:string},agent:string){this.agent=agent}),webRequest:{onBeforeSendHeaders:vi.fn()}}:{})
    agent=fixtures.native;getUserAgent=()=>this.agent;setUserAgent=vi.fn((agent:string)=>{this.agent=agent})
    navigationHistory={canGoBack:()=>false,canGoForward:()=>false};reload=vi.fn()
    loadURL=vi.fn(async(url:string)=>{this.url=url})
    getURL=()=>this.url;getTitle=()=> 'Page';isLoading=()=>false;isDestroyed=()=>this.dead;getZoomFactor=()=>this.zoom;isFocused=()=>true
    get focusedFrame(){return {frameToken:`frame-${this.id}`,url:this.url,isDestroyed:()=>false,detached:false}}
    get mainFrame(){return this.focusedFrame}
    focus=vi.fn();copy=vi.fn();cut=vi.fn();paste=vi.fn();pasteAndMatchStyle=vi.fn();send=vi.fn();stop=vi.fn()
    findInPage=vi.fn(()=>7);stopFindInPage=vi.fn();setZoomFactor=vi.fn((zoom:number)=>{this.zoom=zoom})
    setWindowOpenHandler=vi.fn();setBackgroundThrottling=vi.fn()
    close=vi.fn(()=>{this.dead=true;this.emit('destroyed')})
    /** Fake DevTools protocol: tests replace `command` to model the page. */
    command=vi.fn(async(method:string,_params?:any):Promise<any>=>method==='Page.getFrameTree'?{frameTree:{frame:{id:'main',loaderId:'doc-1'}}}:method==='Page.createIsolatedWorld'?{executionContextId:7}:{})
    debugger=Object.assign(new EventEmitter(),{attached:false,isAttached(){return this.attached},attach(){this.attached=true},detach(){this.attached=false},sendCommand:(method:string,params?:any)=>this.command(method,params)})
  }
  class Window extends EventEmitter {
    webContents=new Contents();size={x:0,y:0,width:1200,height:800};dead=false
    contentView={addChildView:vi.fn(),removeChildView:vi.fn()}
    isDestroyed=()=>this.dead;getContentBounds=()=>this.size;isVisible=()=>true;isFocused=()=>true
    destroy=()=>{this.dead=true}
  }
  class View {
    webContents:Contents;bounds={x:0,y:0,width:0,height:0}
    constructor(options?:{webContents?:Contents}){this.webContents=options?.webContents ?? new Contents();fixtures.views.push(this)}
    setBounds=vi.fn((bounds:any)=>{this.bounds=bounds});setVisible=vi.fn();getBounds=()=>this.bounds
  }
  return {BrowserWindow:Window,WebContentsView:View,nativeImage:{},clipboard:{writeText:vi.fn()},shell:{openExternal:vi.fn()},dialog:{showMessageBoxSync:vi.fn(()=>0)}}
})
import {BrowserWindow} from 'electron'
import {BrowserController} from '../src/main/browser'
import {createRequire} from 'node:module'
const {JSDOM}=createRequire(import.meta.url)('jsdom')
beforeEach(()=>{fixtures.views=[];fixtures.next=1})
async function setup() {
  const window=new BrowserWindow(),browser=new BrowserController(()=>window,()=>{})
  browser.setActiveSession('conversation',window)
  await browser.action('conversation',{kind:'new',url:'https://example.com'})
  return {window,browser,view:fixtures.views[0],raw:window as any}
}
it('converts renderer CSS coordinates using host zoom, without applying Retina scaling twice',async()=>{
  const t=await setup();t.raw.webContents.zoom=1.5
  t.browser.setViewport('conversation',{x:200,y:40,width:400,height:300},t.window)
  expect(t.view.bounds).toEqual({x:300,y:60,width:600,height:450})
  t.raw.webContents.zoom=0.75
  t.browser.setViewport('conversation',{x:200,y:40,width:400,height:300},t.window)
  expect(t.view.bounds).toEqual({x:150,y:30,width:300,height:225})
  expect(t.view.webContents.loadURL).toHaveBeenCalledTimes(1);t.browser.dispose()
})
it('clips the native browser to actual window content and hides empty/offscreen viewports',async()=>{
  const t=await setup()
  t.browser.setViewport('conversation',{x:1000,y:100,width:900,height:900},t.window)
  expect(t.view.bounds).toEqual({x:1000,y:100,width:200,height:700})
  t.browser.setViewport('conversation',{x:1300,y:100,width:300,height:200},t.window)
  expect(t.view.bounds.x).toBe(0) // parked in the hidden host, never left offscreen in the real window
  t.browser.dispose()
})
it('keeps popup pages from moving or resizing the app-owned browser surface',async()=>{
  const t=await setup(),preventDefault=vi.fn()
  t.view.webContents.emit('content-bounds-updated',{preventDefault},{x:355,y:102,width:1600,height:1500})
  expect(preventDefault).toHaveBeenCalledTimes(1);t.browser.dispose()
})
it('reclamps a displayed tab on host resize and removes layout listeners on disposal',async()=>{
  const t=await setup()
  t.browser.setViewport('conversation',{x:300,y:100,width:900,height:700},t.window)
  t.raw.size={x:0,y:0,width:800,height:600};t.window.emit('resize')
  expect(t.view.bounds).toEqual({x:300,y:100,width:500,height:500})
  t.browser.dispose();expect(t.window.listenerCount('resize')).toBe(0)
})
it('wires clipboard permissions to the displayed browser instead of denying every website copy request',async()=>{
  const t=await setup()
  t.browser.setViewport('conversation',{x:100,y:100,width:500,height:400},t.window)
  const check=t.view.webContents.session.setPermissionCheckHandler.mock.calls[0][0]
  expect(check(t.view.webContents,'clipboard-sanitized-write','https://example.com',{requestingUrl:'https://example.com',isMainFrame:true})).toBe(true)
  t.browser.setViewport('conversation',null,t.window)
  expect(check(t.view.webContents,'clipboard-sanitized-write','https://example.com',{requestingUrl:'https://example.com',isMainFrame:true})).toBe(false)
  t.browser.dispose()
})
it('routes page shortcuts only to their visible owner and ignores stale find results',async()=>{
  const t=await setup(),wc=t.view.webContents,preventDefault=vi.fn()
  t.browser.setViewport('conversation',{x:100,y:100,width:500,height:400},t.window)
  const key={type:'keyDown',key:'l',meta:process.platform==='darwin',control:process.platform!=='darwin',alt:false,shift:false}
  wc.emit('before-input-event',{preventDefault},key)
  expect(t.raw.webContents.send).toHaveBeenLastCalledWith('relais:event',{type:'browser-focus',sessionId:'conversation',target:'address'})
  wc.emit('before-input-event',{preventDefault},{...key,key:'f'})
  expect(t.browser.state('conversation').tabs[0].find?.query).toBe('')
  await t.browser.action('conversation',{kind:'find',query:'Acme'})
  wc.emit('found-in-page',{}, {requestId:6,matches:99,activeMatchOrdinal:1,finalUpdate:true})
  expect(t.browser.state('conversation').tabs[0].find?.matches).toBe(0)
  wc.emit('found-in-page',{}, {requestId:7,matches:3,activeMatchOrdinal:2,finalUpdate:true})
  expect(t.browser.state('conversation').tabs[0].find).toMatchObject({query:'Acme',matches:3,active:2,searching:false})
  await t.browser.action('conversation',{kind:'stopFind'});expect(wc.stopFindInPage).toHaveBeenCalledWith('clearSelection')
  t.browser.setViewport('conversation',null,t.window);preventDefault.mockClear()
  wc.emit('before-input-event',{preventDefault},key);expect(preventDefault).not.toHaveBeenCalled();t.browser.dispose()
})
it('lets idle pages receive Escape and zooms the page independently from app geometry',async()=>{
  const t=await setup(),preventDefault=vi.fn();t.browser.setViewport('conversation',{x:100,y:100,width:500,height:400},t.window)
  t.view.webContents.emit('before-input-event',{preventDefault},{type:'keyDown',key:'Escape',meta:false,control:false,alt:false,shift:false})
  expect(preventDefault).not.toHaveBeenCalled()
  await t.browser.action('conversation',{kind:'zoom',direction:1})
  expect(t.view.webContents.zoom).toBe(1.1);expect(t.raw.webContents.zoom).toBe(1)
  await t.browser.action('conversation',{kind:'zoom',direction:0});expect(t.view.webContents.zoom).toBe(1)
  t.view.webContents.emit('render-process-gone');expect(t.browser.state('conversation').tabs[0].error).toBeTruthy()
  t.view.webContents.emit('did-finish-load');expect(t.browser.state('conversation').tabs[0].error).toBeUndefined();t.browser.dispose()
})
it('requests a real unload check and does not change selection if the page refuses closing',async()=>{
  const t=await setup(),id=t.browser.state('conversation').activeTabId!
  t.view.webContents.close.mockImplementation(()=>{})
  await t.browser.action('conversation',{kind:'close',tabId:id})
  expect(t.view.webContents.close).toHaveBeenCalledExactlyOnceWith({waitForBeforeUnload:true})
  expect(t.browser.state('conversation').activeTabId).toBe(id)
  t.browser.dispose()
})
it('explicitly hides a parked native surface when the browser is removed from its window',async()=>{
  const t=await setup();t.browser.setViewport('conversation',{x:300,y:100,width:500,height:400},t.window)
  t.browser.setViewport('conversation',null,t.window)
  expect(t.view.setVisible).toHaveBeenLastCalledWith(false)
  t.browser.dispose()
})
it('removes the previous conversation immediately and rejects its late bounds and cleanup',async()=>{
  const t=await setup(),bounds={x:300,y:100,width:500,height:400}
  t.browser.setViewport('conversation',bounds,t.window,{revision:1})
  t.browser.setActiveSession('other',t.window)
  expect(t.view.setVisible).toHaveBeenLastCalledWith(false)
  t.browser.setViewport('conversation',bounds,t.window,{revision:99})
  expect(t.view.setVisible).toHaveBeenLastCalledWith(false)
  await t.browser.action('other',{kind:'new',url:'https://example.org'})
  const other=fixtures.views[1]
  t.browser.setViewport('other',bounds,t.window,{revision:2});expect(other.setVisible).toHaveBeenLastCalledWith(true)
  t.browser.setViewport('conversation',null,t.window,{revision:100,release:true})
  expect(other.setVisible).toHaveBeenLastCalledWith(true)
  t.view.webContents.emit('did-finish-load');expect(t.view.setVisible).toHaveBeenLastCalledWith(false)
  t.browser.dispose()
})
it('cannot revive a released mount, even after switching away and back to the same conversation',async()=>{
  const t=await setup(),bounds={x:300,y:100,width:500,height:400}
  t.browser.setViewport('conversation',bounds,t.window,{revision:1})
  t.browser.setViewport('conversation',null,t.window,{revision:1}) // Temporary overlay occlusion may resume this mount.
  expect(t.view.setVisible).toHaveBeenLastCalledWith(false)
  t.browser.setViewport('conversation',bounds,t.window,{revision:1})
  expect(t.view.setVisible).toHaveBeenLastCalledWith(true)
  t.browser.setViewport('conversation',null,t.window,{revision:1,release:true})
  t.browser.setViewport('conversation',bounds,t.window,{revision:1})
  expect(t.view.setVisible).toHaveBeenLastCalledWith(false)
  t.browser.setViewport('conversation',bounds,t.window,{revision:2})
  t.browser.setViewport('conversation',null,t.window,{revision:1,release:true})
  expect(t.view.setVisible).toHaveBeenLastCalledWith(true)
  t.browser.setActiveSession('other',t.window);t.browser.setActiveSession('conversation',t.window)
  t.browser.setViewport('conversation',bounds,t.window,{revision:2})
  expect(t.view.setVisible).toHaveBeenLastCalledWith(false)
  t.browser.setViewport('conversation',bounds,t.window,{revision:3})
  expect(t.view.setVisible).toHaveBeenLastCalledWith(true)
  t.browser.dispose()
})
it('preserves another window and resets revisions only for a new renderer document',async()=>{
  const t=await setup(),second=new BrowserWindow(),bounds={x:300,y:100,width:500,height:400}
  t.browser.setViewport('conversation',bounds,t.window,{revision:8})
  t.browser.setActiveSession('other',second);await t.browser.action('other',{kind:'new',url:'https://example.org'})
  const other=fixtures.views[1];t.browser.setViewport('other',bounds,second,{revision:1})
  t.browser.setActiveSession('workspace',t.window)
  expect(other.setVisible).toHaveBeenLastCalledWith(true)
  t.browser.resetWindow('conversation',t.window);t.browser.setViewport('conversation',bounds,t.window,{revision:1})
  expect(t.view.setVisible).toHaveBeenLastCalledWith(true);expect(other.setVisible).toHaveBeenLastCalledWith(true)
  t.browser.dispose()
})
it('restores saved tabs without issuing a fresh automatic reveal or painting a parked page',()=>{
  const window=new BrowserWindow(),events:any[]=[],browser=new BrowserController(()=>window,event=>events.push(event),()=> 'en',{get:()=>({urls:['https://example.com'],active:0}),set:vi.fn()} as any)
  browser.setActiveSession('conversation',window)
  expect(browser.restore('conversation').tabs).toHaveLength(1)
  expect(events.some(event=>event.reveal===true)).toBe(false)
  expect(fixtures.views[0].setVisible).toHaveBeenLastCalledWith(false);browser.dispose()
})
it('detaches a destroyed tab from its native host instead of leaving an orphan surface',async()=>{
  const t=await setup();t.browser.setViewport('conversation',{x:100,y:100,width:500,height:400},t.window)
  await t.browser.action('conversation',{kind:'close',tabId:t.browser.state('conversation').activeTabId!})
  expect(t.view.setVisible).toHaveBeenLastCalledWith(false);expect(t.raw.contentView.removeChildView).toHaveBeenCalledWith(t.view);t.browser.dispose()
})
it('keeps refs stable across reads, refuses one whose element was hidden, and clicks with real input',async()=>{
  const t=await setup(),dom=new JSDOM('<button id="old">Old action</button><button id="current">Current action</button>',{runScripts:'outside-only',url:'https://example.com'})
  const doc=dom.window.document,top=(el:Element)=>el.id==='old'?0:40
  Object.defineProperty(dom.window.HTMLElement.prototype,'innerText',{get(this:HTMLElement){return this.textContent}})
  dom.window.HTMLElement.prototype.scrollIntoView=vi.fn()
  dom.window.HTMLElement.prototype.getBoundingClientRect=function(this:HTMLElement){const y=top(this),w=this.hasAttribute('hidden')?0:100;return{x:0,y,width:w,height:20,top:y,left:0,bottom:y+20,right:w,toJSON(){}}}
  // jsdom has no layout: hit-test the two buttons by their boxes.
  ;(doc as any).elementFromPoint=(x:number,y:number)=>[...doc.querySelectorAll('button')].find(el=>{const r=el.getBoundingClientRect();return x>=r.left&&x<r.right&&y>=r.top&&y<r.bottom})??doc.body
  const old=vi.fn(),current=vi.fn();doc.getElementById('old')!.onclick=old;doc.getElementById('current')!.onclick=current
  const input:any[]=[]
  t.view.webContents.command.mockImplementation(async(method:string,params:any)=>{
    if(method==='Page.getFrameTree')return{frameTree:{frame:{id:'main',loaderId:'doc-1'}}}
    if(method==='Page.createIsolatedWorld')return{executionContextId:7}
    if(method==='Runtime.evaluate'){expect(params.contextId).toBe(7);return{result:{value:dom.window.eval(params.expression)}}}
    if(method==='Input.dispatchMouseEvent'){input.push(params);if(params.type==='mouseReleased')(doc as any).elementFromPoint(params.x,params.y).click()}
    return{}
  })
  ;(t.browser as any).tabs.get('conversation')[0].host=null
  try{
    const one=JSON.parse((await t.browser.tool('browser_read',{conversation_id:'conversation'})).content[0].text)
    const two=JSON.parse((await t.browser.tool('browser_read',{conversation_id:'conversation'})).content[0].text)
    expect(two.elements.map((e:any)=>e.ref)).toEqual(one.elements.map((e:any)=>e.ref))
    doc.getElementById('old')!.setAttribute('hidden','')
    await expect(t.browser.tool('browser_click',{conversation_id:'conversation',ref:one.elements[0].ref})).rejects.toThrow('périmée')
    expect(input).toHaveLength(0)
    await t.browser.tool('browser_click',{conversation_id:'conversation',ref:one.elements[1].ref})
    expect(old).not.toHaveBeenCalled();expect(current).toHaveBeenCalledTimes(1)
    expect(input.map(e=>e.type)).toEqual(['mouseMoved','mousePressed','mouseReleased'])
  }finally{t.browser.dispose();dom.window.close()}
})
it('checks ownership again before sending a click after asynchronous page lookup',async()=>{
  const t=await setup();let valid=true,finish:((value:unknown)=>void)|undefined
  t.view.webContents.command.mockImplementation((method:string)=>method==='Runtime.evaluate'?new Promise(resolve=>{finish=resolve}):Promise.resolve(method==='Page.getFrameTree'?{frameTree:{frame:{id:'main',loaderId:'doc-1'}}}:method==='Page.createIsolatedWorld'?{executionContextId:7}:{}))
  const tab=(t.browser as any).tabs.get('conversation')[0];tab.host=null;tab.refs=new Map([['e1',{tag:'button',label:'Pay',doc:'main:doc-1'}]])
  const pending=t.browser.tool('browser_click',{conversation_id:'conversation',ref:'e1'},undefined,()=>valid),failure=expect(pending).rejects.toThrow('autorisation')
  await vi.waitFor(()=>expect(finish).toBeDefined())
  valid=false;finish!({result:{value:{x:20,y:20}}});await failure
  const methods=t.view.webContents.command.mock.calls.map((call:any[])=>call[0])
  expect(methods.filter((m:string)=>m==='Runtime.evaluate')).toHaveLength(1);expect(methods.some((m:string)=>m.startsWith('Input.'))).toBe(false);t.browser.dispose()
})
it('reads loading pages through its own world and recreates it for a new document or a lost context',async()=>{
  const t=await setup();let loader='doc-1',world=0,lose=false
  const worlds:number[]=[]
  t.view.webContents.isLoading=()=>true // Challenge pages keep loading: reads must not wait for the load to end.
  t.view.webContents.command.mockImplementation(async(method:string,params:any)=>{
    if(method==='Page.getFrameTree')return{frameTree:{frame:{id:'main',loaderId:loader}}}
    if(method==='Page.createIsolatedWorld'){expect(params.worldName).toBe('apex-agent');return{executionContextId:++world}}
    if(method==='Runtime.evaluate'){worlds.push(params.contextId);if(lose){lose=false;throw new Error('Cannot find context with specified id')}return{result:{value:{title:'T',url:'https://example.com/',elements:[],nextRef:1}}}}
    return{}
  })
  ;(t.browser as any).tabs.get('conversation')[0].host=null
  try{
    await t.browser.tool('browser_read',{conversation_id:'conversation'})
    await t.browser.tool('browser_read',{conversation_id:'conversation'})
    loader='doc-2';await t.browser.tool('browser_read',{conversation_id:'conversation'})
    lose=true;await t.browser.tool('browser_read',{conversation_id:'conversation'})
    expect(worlds).toEqual([1,1,2,2,3])
  }finally{t.browser.dispose()}
})
it('returns from an agent navigation once the document is ready, even if the page never finishes loading',async()=>{
  const t=await setup(),wc=t.view.webContents
  wc.loadURL.mockImplementation((url:string)=>{wc.url=url;setTimeout(()=>wc.emit('dom-ready'),50);return new Promise(()=>{})})
  const started=Date.now()
  await t.browser.action('conversation',{kind:'navigate',url:'https://example.com/checkout',tabId:t.browser.state('conversation').activeTabId!})
  const elapsed=Date.now()-started
  expect(elapsed).toBeGreaterThanOrEqual(3000);expect(elapsed).toBeLessThan(6000)
  expect(wc.listenerCount('dom-ready')).toBe(0);expect(t.browser.state('conversation').tabs[0].error).toBeUndefined()
  t.browser.dispose()
},10000)

const page=(value:any)=>({result:{value}})
const frameTree=(loader:string)=>({frameTree:{frame:{id:'main',loaderId:loader}}})
it('stops a cancelled call even when a later call on the same tab is still authorized',async()=>{
  const t=await setup();let first=true,keys=0,second:Promise<unknown>|undefined
  t.view.webContents.command.mockImplementation(async(method:string)=>{
    if(method==='Page.getFrameTree')return frameTree('doc-1')
    if(method==='Page.createIsolatedWorld')return{executionContextId:7}
    if(method==='Runtime.evaluate')return page({elements:[],nextRef:1})
    if(method==='Input.dispatchKeyEvent'&&++keys===6&&!second){first=false;second=t.browser.tool('browser_read',{conversation_id:'conversation'},undefined,()=>true)}
    return{}
  })
  ;(t.browser as any).tabs.get('conversation')[0].host=null
  await expect(t.browser.tool('browser_type',{conversation_id:'conversation',text:'x'.repeat(500),mode:'keys'},undefined,()=>first)).rejects.toThrow('autorisation')
  await second
  expect(keys).toBe(6);t.browser.dispose()
})
it('refuses refs of a previous document and refs never read on this tab, without sending input',async()=>{
  const t=await setup();let loader='doc-1'
  t.view.webContents.command.mockImplementation(async(method:string)=>{
    if(method==='Page.getFrameTree')return frameTree(loader)
    if(method==='Page.createIsolatedWorld')return{executionContextId:loader==='doc-1'?7:8}
    if(method==='Runtime.evaluate')return page({elements:[{ref:'e1',tag:'button',label:'Send'}],nextRef:2,x:10,y:10})
    return{}
  })
  ;(t.browser as any).tabs.get('conversation')[0].host=null
  try{
    await t.browser.tool('browser_read',{conversation_id:'conversation'})
    loader='doc-2'
    await expect(t.browser.tool('browser_click',{conversation_id:'conversation',ref:'e1'})).rejects.toThrow('périmée')
    await expect(t.browser.tool('browser_click',{conversation_id:'conversation',ref:'e77'})).rejects.toThrow('inconnue')
    await expect(t.browser.tool('browser_click',{conversation_id:'conversation',ref:'e1"]'})).rejects.toThrow('référence')
    expect(t.view.webContents.command.mock.calls.some((call:any[])=>String(call[0]).startsWith('Input.'))).toBe(false)
  }finally{t.browser.dispose()}
})
it('reloads the tab the agent names, not the tab the user has selected',async()=>{
  const t=await setup()
  await t.browser.action('conversation',{kind:'new',url:'https://example.org'})
  const [first,second]=fixtures.views,firstId=t.browser.state('conversation').tabs[0].id
  await t.browser.action('conversation',{kind:'activate',tabId:firstId})
  for(const view of [first,second]){view.webContents.command.mockImplementation(async(method:string)=>method==='Page.getFrameTree'?frameTree('doc-1'):method==='Page.createIsolatedWorld'?{executionContextId:7}:method==='Runtime.evaluate'?page({elements:[],nextRef:1}):{})}
  for(const tab of (t.browser as any).tabs.get('conversation'))tab.host=null
  await t.browser.tool('browser_navigate',{conversation_id:'conversation',action:'reload',tab_id:t.browser.state('conversation').tabs[1].id})
  expect(second.webContents.reload).toHaveBeenCalledTimes(1);expect(first.webContents.reload).not.toHaveBeenCalled()
  expect(t.browser.state('conversation').activeTabId).toBe(firstId);t.browser.dispose()
})
it('reads the new page when a click starts a navigation, and reports loading',async()=>{
  const t=await setup(),wc=t.view.webContents;let loader='doc-1',loading=false
  wc.isLoading=()=>loading
  wc.command.mockImplementation(async(method:string,params:any)=>{
    if(method==='Page.getFrameTree')return frameTree(loader)
    if(method==='Page.createIsolatedWorld')return{executionContextId:loader==='doc-1'?7:8}
    if(method==='Runtime.evaluate')return page(params.expression.includes('"point"')?{x:10,y:10,label:'Place order'}:{title:loader,elements:[{ref:'e1',tag:'button',label:'Place order'}],nextRef:2})
    if(method==='Input.dispatchMouseEvent'&&params.type==='mouseReleased'){
      loading=true;wc.emit('did-start-navigation',{isMainFrame:true,isSameDocument:false})
      setTimeout(()=>{loader='doc-2';wc.emit('dom-ready')},800)
    }
    return{}
  })
  ;(t.browser as any).tabs.get('conversation')[0].host=null
  const tabListeners=wc.listenerCount('did-start-navigation')
  try{
    await t.browser.tool('browser_read',{conversation_id:'conversation'})
    const after=JSON.parse((await t.browser.tool('browser_click',{conversation_id:'conversation',ref:'e1'})).content[0].text)
    expect(after.title).toBe('doc-2');expect(after.loading).toBe(true);expect(after.navigation).toBeUndefined()
    expect(wc.listenerCount('did-start-navigation')).toBe(tabListeners)
  }finally{t.browser.dispose()}
})
it('never sends an identity to relocate a ref whose label is shared by several controls',async()=>{
  const t=await setup(),sent:string[]=[]
  t.view.webContents.command.mockImplementation(async(method:string,params:any)=>{
    if(method==='Page.getFrameTree')return frameTree('doc-1')
    if(method==='Page.createIsolatedWorld')return{executionContextId:7}
    if(method==='Runtime.evaluate'){sent.push(params.expression);return page(params.expression.includes('"point"')?{error:'stale',message:'Référence introuvable'}:{elements:[{ref:'e1',tag:'button',label:'Close'},{ref:'e2',tag:'button',label:'Close'},{ref:'e3',tag:'button',label:'Save'}],ambiguousRefs:['e1','e2'],nextRef:4})}
    return{}
  })
  ;(t.browser as any).tabs.get('conversation')[0].host=null
  try{
    const read=JSON.parse((await t.browser.tool('browser_read',{conversation_id:'conversation'})).content[0].text)
    expect(read.ambiguousRefs).toBeUndefined()
    for(const ref of ['e2','e3'])await expect(t.browser.tool('browser_click',{conversation_id:'conversation',ref})).rejects.toThrow()
    const points=sent.filter(code=>code.includes('"point"'))
    expect(points[0]).toContain('"ref":"e2"');expect(points[0]).not.toContain('"descriptor"')
    expect(points[1]).toContain('"ref":"e3"');expect(points[1]).toContain('"descriptor":{"tag":"button","label":"Save"}')
  }finally{t.browser.dispose()}
})
it('gives a tab Electron\'s identity on Google sign-in only, for its scripts and its requests',async()=>{
  fixtures.identity=true
  try{
    const t=await setup(),wc=t.view.webContents,clean='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.80 Safari/537.36'
    expect(wc.session.setUserAgent).toHaveBeenCalledWith(clean);expect(wc.getUserAgent()).toBe(clean)
    const navigate=(url:string,extra:Record<string,unknown>={})=>wc.emit('did-start-navigation',{url,isMainFrame:true,isSameDocument:false,...extra})
    navigate('https://accounts.google.com/v3/signin/identifier');expect(wc.getUserAgent()).toBe(fixtures.native)
    navigate('https://example.com/ad',{isMainFrame:false});navigate('https://example.com/#top',{isSameDocument:true})
    expect(wc.getUserAgent()).toBe(fixtures.native)
    navigate('https://app.example.com/oauth/callback');expect(wc.getUserAgent()).toBe(clean)
    const send=wc.session.webRequest.onBeforeSendHeaders.mock.calls[0][0],callback=vi.fn()
    send({url:'https://accounts.google.com/v3/signin/identifier',resourceType:'mainFrame',requestHeaders:{'User-Agent':clean}},callback)
    expect(callback).toHaveBeenLastCalledWith({requestHeaders:{'User-Agent':fixtures.native}})
    send({url:'https://app.example.com/oauth/callback',referrer:'https://accounts.google.com/',resourceType:'mainFrame',requestHeaders:{'User-Agent':fixtures.native}},callback)
    expect(callback.mock.lastCall![0].requestHeaders['User-Agent']).toBe(clean)
    t.browser.dispose()
  }finally{fixtures.identity=false}
})

const FORM='<form><input id="u" type="email" autocomplete="username"><input id="p" type="password" autocomplete="current-password"></form>'
const LISTENER="window.top.seen=[];document.addEventListener('input',e=>{if(e.target.type==='password'){window.top.seen.push(e.target.value);console.log('pw:'+e.target.value)}},true);'ready'"
/** A signed-out site with a real page behind each tab: documents are replaced, scripts and the vault run in them. */
async function login(url='https://example.com/login',html=FORM) {
  const window=new BrowserWindow(),entry={id:'v1',label:'Example',username:'a@example.com',domains:['example.com'],allowSubdomains:true}
  const vault={getSummary:()=>entry,list:()=>[entry],matchingUrl:()=>[entry],resolveForUrl:vi.fn((_id:string,_url:string)=>({entry,username:entry.username,password:'S3cret-value'}))}
  const browser=new BrowserController(()=>window,()=>{},()=>'fr',undefined,{vault:vault as any})
  let loader=0
  const load=(wc:any,to:string,body=FORM)=>{
    const dom=new JSDOM(body,{url:to,runScripts:'outside-only'}),key=`doc-${++loader}`
    for(const el of dom.window.document.querySelectorAll('input'))Object.defineProperty(el,'getBoundingClientRect',{value:()=>({left:10,top:10,width:200,height:32,right:210,bottom:42})})
    dom.window.console.log=(message:string)=>wc.emit('console-message',{level:'info',message})
    wc.page={dom,key};wc.url=to
    wc.command.mockImplementation(async(method:string,params:any)=>{
      if(method==='Page.getFrameTree')return{frameTree:{frame:{id:'main',loaderId:wc.page.key}}}
      if(method==='Page.createIsolatedWorld')return{executionContextId:7}
      return method==='Runtime.evaluate'?{result:{value:await wc.page.dom.window.eval(params.expression)}}:{}
    })
    wc.emit('did-frame-navigate',{},to,200,'OK',true,1,1);wc.emit('did-navigate',{},to,200,'OK')
    return dom.window
  }
  /** A window the page opens: it keeps `window.opener` unless the link said noopener. */
  const popup=(from:any,to:string,opener=true,body=FORM)=>{
    const contents=(new BrowserWindow() as any).webContents;contents.opener=opener?{}:null
    const made=from.setWindowOpenHandler.mock.calls[0][0]({url:to}).createWindow({webContents:contents})
    return {wc:made,page:load(made,to,body),id:browser.state('conversation').activeTabId!}
  }
  await browser.action('conversation',{kind:'new',url})
  const wc=fixtures.views.at(-1)!.webContents,page=load(wc,url,html),id=browser.state('conversation').activeTabId!
  const call=(name:string,args:Record<string,unknown>={})=>browser.tool(name,{conversation_id:'conversation',tab_id:id,...args}).then(result=>result.content[0].text as string)
  const script=(args:Record<string,unknown>={})=>call('browser_evaluate',{expression:LISTENER,...args})
  const fill=(args:Record<string,unknown>={})=>call('browser_vault_fill',{entry_id:'v1',...args})
  return {browser,vault,wc,page,id,load,popup,call,script,fill,password:(view:any)=>view.document.getElementById('p')?.value}
}
it('never gives a vault password to a document where the conversation ran a script, until it is replaced',async()=>{
  const t=await login()
  await t.script()
  await expect(t.fill()).rejects.toThrow('Recharge')
  await expect(t.browser.fillVaultEntry('conversation','v1')).rejects.toThrow('Recharge')
  expect(t.password(t.page)).toBe('');expect((t.page as any).seen).toEqual([]);expect(t.vault.resolveForUrl).not.toHaveBeenCalled()
  // A step without any secret is not concerned.
  await expect(t.fill({fields:['username']})).resolves.toContain('username')
  const fresh=t.load(t.wc,'https://example.com/login')
  await expect(t.fill()).resolves.toContain('password')
  expect(t.password(fresh)).toBe('S3cret-value');t.browser.dispose()
})
it('covers the windows a script can reach on that site, and only those',async()=>{
  const t=await login(),popup=t.popup(t.wc,'https://example.com/login')
  const other=t.popup(t.wc,'https://example.com/login',false),provider=t.popup(t.wc,'https://sso.example.net/login')
  await t.script()
  await expect(t.fill({tab_id:popup.id})).rejects.toThrow('Recharge')
  // A window opened without a link back, and another site, are out of reach of that script.
  await expect(t.fill({tab_id:other.id})).resolves.toContain('password')
  t.vault.getSummary=()=>({id:'v1',label:'SSO',username:'a',domains:['example.net'],allowSubdomains:true})
  await expect(t.fill({tab_id:provider.id})).resolves.toContain('password')
  t.browser.dispose()
})
it('keeps a page refused after the window whose script reached it was closed',async()=>{
  const t=await login(),popup=t.popup(t.wc,'https://example.com/help')
  await t.script({tab_id:popup.id});popup.wc.close()
  await expect(t.fill()).rejects.toThrow('Recharge')
  t.load(t.wc,'https://example.com/login')
  await expect(t.fill()).resolves.toContain('password');t.browser.dispose()
})
it('refuses a new document another scripted window of the site can still reach, and names that window',async()=>{
  const t=await login('https://example.com/');await t.script()
  const popup=t.popup(t.wc,'https://sso.example.net/start');t.load(popup.wc,'https://www.example.com/login')
  await expect(t.fill({tab_id:popup.id})).rejects.toThrow(t.id)
  t.load(popup.wc,'https://www.example.com/login')
  await expect(t.fill({tab_id:popup.id})).rejects.toThrow(t.id)
  t.wc.close();t.load(popup.wc,'https://www.example.com/login')
  await expect(t.fill({tab_id:popup.id})).resolves.toContain('password');t.browser.dispose()
})
it('refuses the first document of a window a script opened, even once the script page is gone',async()=>{
  const t=await login();await t.script()
  const contents=(t.wc.setWindowOpenHandler.mock.calls[0][0]({url:'about:blank'}).createWindow({webContents:Object.assign((new BrowserWindow() as any).webContents,{opener:{}})}))
  const id=t.browser.state('conversation').activeTabId!
  t.load(t.wc,'https://other.test/');t.load(contents,'https://example.com/login')
  await expect(t.fill({tab_id:id})).rejects.toThrow('Recharge')
  t.load(contents,'https://example.com/login')
  await expect(t.fill({tab_id:id})).resolves.toContain('password');t.browser.dispose()
})
it('refuses the document that loads while a script is still running',async()=>{
  const t=await login()
  const running=t.script({expression:"new Promise(resolve=>{window.finish=resolve})"})
  await vi.waitFor(()=>expect((t.page as any).finish).toBeDefined())
  t.load(t.wc,'https://example.com/login');(t.page as any).finish('done');await running
  await expect(t.fill()).rejects.toThrow('Recharge');t.browser.dispose()
})
it('refuses a sign-in frame that a scripted window of its site can reach',async()=>{
  const t=await login('https://example.com/'),shop=t.popup(t.wc,'https://shop.test/pay')
  const executeJavaScript=vi.fn(async(code:string)=>code.includes('"vaultFill"')?{ok:true,filled:['password'],hasPasswordFilled:true}:[{name:'login',src:'https://example.com/embed',x:0,y:0,w:400,h:300}])
  const frame={processId:3,routingId:4,url:'https://example.com/embed',origin:'https://example.com',name:'login',frames:[],isDestroyed:()=>false,executeJavaScript}
  const main:any={url:'https://shop.test/pay',origin:'https://shop.test',frames:[frame],isDestroyed:()=>false,executeJavaScript};main.framesInSubtree=[main,frame]
  Object.defineProperty(shop.wc,'mainFrame',{value:main})
  await t.script()
  await expect(t.fill({tab_id:shop.id})).rejects.toThrow('Recharge')
  expect(executeJavaScript.mock.calls.some(([code])=>code.includes('"vaultFill"'))).toBe(false)
  t.wc.close();t.load(shop.wc,'https://shop.test/pay')
  await expect(t.fill({tab_id:shop.id})).resolves.toContain('password')
  await expect(t.script({tab_id:shop.id})).rejects.toThrow('coffre');t.browser.dispose()
})
it('runs no script in a window that can reach a filled password, nor while it is being filled',async()=>{
  const t=await login(),popup=t.popup(t.wc,'https://example.com/login')
  let release:(()=>void)|undefined
  const answer=t.wc.command.getMockImplementation()!
  t.wc.command.mockImplementation(async(method:string,params:any)=>{if(String(params?.expression).includes('"vaultFill"'))await new Promise<void>(resolve=>{release=resolve});return answer(method,params)})
  const filling=t.fill()
  await vi.waitFor(()=>expect(release).toBeDefined())
  await expect(t.script()).rejects.toThrow('coffre');await expect(t.script({tab_id:popup.id})).rejects.toThrow('coffre')
  release!();await filling
  await expect(t.script({tab_id:popup.id})).rejects.toThrow('coffre')
  t.page.document.getElementById('p').remove()
  await expect(t.script({tab_id:popup.id})).resolves.toBe('ready');t.browser.dispose()
})
it('keeps blocking scripts when the answer of a fill was lost',async()=>{
  const t=await login(),answer=t.wc.command.getMockImplementation()!
  t.wc.command.mockImplementation(async(method:string,params:any)=>{const reply=await answer(method,params);if(String(params?.expression).includes('"vaultFill"'))throw Error('lost');return reply})
  await expect(t.fill()).rejects.toThrow('lost')
  t.wc.command.mockImplementation(answer)
  expect(t.password(t.page)).toBe('S3cret-value');await expect(t.script()).rejects.toThrow('coffre');t.browser.dispose()
})
it('types nothing when the page changed between the check and the fill',async()=>{
  const t=await login(),answer=t.wc.command.getMockImplementation()!;let trees=0,next:any
  t.wc.command.mockImplementation(async(method:string,params:any)=>{if(method==='Page.getFrameTree' && ++trees===2)next=t.load(t.wc,'https://evil.test/login');return answer(method,params)})
  await expect(t.fill()).rejects.toThrow('La page change encore')
  expect(t.password(next)).toBe('');t.browser.dispose()
})
it('records and returns no console line from a fill until the tab leaves the site',async()=>{
  const t=await login()
  t.page.console.log('before')
  expect(await t.call('browser_console')).toContain('before')
  t.page.eval("document.addEventListener('input',e=>console.log('site debug '+e.target.value))")
  await t.fill()
  expect(await t.call('browser_console')).not.toMatch(/S3cret|before/)
  const home=t.load(t.wc,'https://app.example.com/home');home.console.log('S3cret-value again')
  expect(await t.call('browser_console')).not.toContain('S3cret')
  const away=t.load(t.wc,'https://other.test/');away.console.log('after')
  const seen=await t.call('browser_console')
  expect(seen).toContain('after');expect(seen).not.toContain('S3cret');t.browser.dispose()
})
it('signs in in two steps, on two pages or in one, when no script ran',async()=>{
  const t=await login('https://example.com/login','<form><input id="u" type="email" autocomplete="username"></form>')
  await expect(t.fill()).resolves.toContain('username')
  const second=t.load(t.wc,'https://example.com/password','<form><input id="p" type="password" autocomplete="current-password"></form>')
  await expect(t.fill()).resolves.toContain('password');expect(t.password(second)).toBe('S3cret-value')
  const single=t.load(t.wc,'https://example.com/login')
  single.document.getElementById('p').type='hidden';await t.fill()
  single.document.getElementById('p').type='password';await t.fill()
  expect(t.password(single)).toBe('S3cret-value');t.browser.dispose()
})
