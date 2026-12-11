import {EventEmitter} from 'node:events'
import {beforeEach,expect,it,vi} from 'vitest'
import type {BrowserWindow,MenuItemConstructorOptions,WebContents} from 'electron'
const menu=vi.hoisted(()=>({items:[] as MenuItemConstructorOptions[],popup:vi.fn()}))
vi.mock('electron',()=>({Menu:{buildFromTemplate:(items:MenuItemConstructorOptions[])=>{menu.items=items;return {popup:menu.popup}}}}))
import {BrowserEditing} from '../src/main/browserEditing'

let sequence=0
function setup(sharedSession?:any) {
  const wc=Object.assign(new EventEmitter(),{
    id:++sequence,focused:true,dead:false,
    session:sharedSession ?? {setPermissionCheckHandler:vi.fn(),setPermissionRequestHandler:vi.fn()},
    focusedFrame:{frameToken:`frame-${sequence}`,url:'https://example.com/editor',isDestroyed:()=>false,detached:false},mainFrame:{} as any,
    isFocused(){return this.focused},isDestroyed(){return this.dead},focus:vi.fn(),copy:vi.fn(),cut:vi.fn(),paste:vi.fn(),pasteAndMatchStyle:vi.fn(),selectAll:vi.fn(),copyImageAt:vi.fn()
  })
  wc.mainFrame=wc.focusedFrame
  const window={focused:true,visible:true,isFocused(){return this.focused},isVisible(){return this.visible},isDestroyed:()=>false}
  let visible=true
  return {wc,window,visible:()=>visible,setVisible:(value:boolean)=>{visible=value}}
}
function register(editing:BrowserEditing,t:ReturnType<typeof setup>){editing.register(t.wc as unknown as WebContents,()=>t.window as unknown as BrowserWindow,t.visible)}
const details={requestingUrl:'https://example.com/editor',isMainFrame:true}
beforeEach(()=>{sequence=0;menu.items=[];menu.popup.mockClear()})

it('allows website copy in the focused page and user-triggered read after native input, with navigation/blur invalidation',()=>{
  const t=setup(),editing=new BrowserEditing();register(editing,t)
  const check=t.wc.session.setPermissionCheckHandler.mock.calls[0][0],request=t.wc.session.setPermissionRequestHandler.mock.calls[0][0]
  expect(check(t.wc,'clipboard-sanitized-write','https://example.com',details)).toBe(true)
  expect(check(t.wc,'clipboard-read','https://example.com',details)).toBe(false)
  t.wc.emit('before-mouse-event',{}, {type:'mouseUp'})
  expect(check(t.wc,'clipboard-read','https://example.com',details)).toBe(true)
  const callback=vi.fn();request(t.wc,'clipboard-read',callback,details);expect(callback).toHaveBeenCalledExactlyOnceWith(true)
  t.wc.emit('blur');expect(check(t.wc,'clipboard-read','https://example.com',details)).toBe(false)
  t.wc.emit('before-mouse-event',{}, {type:'mouseUp'});t.wc.emit('did-start-loading')
  expect(check(t.wc,'clipboard-read','https://example.com',details)).toBe(false);editing.dispose()
})
it('uses the requesting tab in a shared session and denies hidden, unknown, inactive and unfocused frames',()=>{
  const one=setup(),two=setup(one.wc.session),editing=new BrowserEditing();register(editing,one);register(editing,two)
  expect(one.wc.session.setPermissionCheckHandler).toHaveBeenCalledTimes(1)
  const check=one.wc.session.setPermissionCheckHandler.mock.calls[0][0]
  expect(check(one.wc,'clipboard-sanitized-write','https://example.com',details)).toBe(true)
  two.setVisible(false);expect(check(two.wc,'clipboard-sanitized-write','https://example.com',details)).toBe(false)
  one.window.focused=false;expect(check(one.wc,'clipboard-sanitized-write','https://example.com',details)).toBe(false)
  one.window.focused=true;expect(check(null,'clipboard-read','https://example.com',details)).toBe(false)
  expect(check(one.wc,'media','https://example.com',details)).toBe(false)
  expect(check(one.wc,'clipboard-sanitized-write','https://other.example',{...details,requestingUrl:'https://other.example'})).toBe(false)
  expect(check(one.wc,'clipboard-sanitized-write','https://example.com',{...details,isMainFrame:false})).toBe(false)
  editing.dispose();expect(one.wc.listenerCount('before-input-event')).toBe(0)
  expect(check(one.wc,'clipboard-sanitized-write','https://example.com',details)).toBe(false)
})
it('delivers one native editing command per keydown and suppresses the duplicate page/menu shortcut',()=>{
  const t=setup(),editing=new BrowserEditing();register(editing,t)
  const base={type:'keyDown',key:'v',meta:process.platform==='darwin',control:process.platform!=='darwin',alt:false,shift:false}
  const event={preventDefault:vi.fn()}
  t.wc.emit('before-input-event',event,base)
  expect(t.wc.paste).toHaveBeenCalledTimes(1);expect(event.preventDefault).toHaveBeenCalledTimes(1)
  t.wc.emit('before-input-event',event,{...base,type:'keyUp'});expect(t.wc.paste).toHaveBeenCalledTimes(1)
  t.wc.emit('before-input-event',event,{...base,key:'c'});expect(t.wc.copy).toHaveBeenCalledTimes(1)
  t.wc.emit('before-input-event',event,{...base,key:'x'});expect(t.wc.cut).toHaveBeenCalledTimes(1)
  t.wc.emit('before-input-event',event,{...base,shift:true});expect(t.wc.pasteAndMatchStyle).toHaveBeenCalledTimes(1)
  t.setVisible(false);t.wc.emit('before-input-event',event,base);expect(t.wc.paste).toHaveBeenCalledTimes(1)
  editing.dispose()
})
it('targets the native context menu at the clicked page and blocks stale paste after navigation',()=>{
  const t=setup(),editing=new BrowserEditing(()=> 'en');register(editing,t)
  const params={isEditable:true,editFlags:{canCut:true,canCopy:true,canPaste:true,canSelectAll:true},frame:t.wc.focusedFrame}
  t.wc.emit('context-menu',{},params)
  expect(menu.popup).toHaveBeenCalledWith({window:t.window,frame:t.wc.focusedFrame})
  const paste=menu.items.find(item=>item.label==='Paste')!
  expect(paste.enabled).toBe(true);(paste.click as ()=>void)();expect(t.wc.paste).toHaveBeenCalledTimes(1)
  t.wc.emit('did-start-loading');(paste.click as ()=>void)();expect(t.wc.paste).toHaveBeenCalledTimes(1)
  editing.dispose()
})
it('copies an image through Chromium and removes listeners when the page is destroyed',()=>{
  const t=setup(),editing=new BrowserEditing(()=> 'en');register(editing,t)
  t.wc.emit('context-menu',{}, {isEditable:false,editFlags:{canCopy:false,canSelectAll:true},mediaType:'image',hasImageContents:true,x:24,y:60})
  ;(menu.items.find(item=>item.label==='Copy image')!.click as ()=>void)()
  expect(t.wc.copyImageAt).toHaveBeenCalledExactlyOnceWith(24,60)
  t.wc.emit('destroyed');expect(t.wc.listenerCount('before-input-event')).toBe(0);editing.dispose()
})
it('targets link actions and prevents using a stale or unsupported link menu',()=>{
  const t=setup(),links={open:vi.fn(),copy:vi.fn()},editing=new BrowserEditing(()=> 'en',links);register(editing,t)
  const params={isEditable:false,editFlags:{canCopy:false,canSelectAll:true},linkURL:'https://example.com/report'}
  t.wc.emit('context-menu',{},params)
  ;(menu.items.find(item=>item.label==='Open link in new tab')!.click as ()=>void)()
  expect(links.open).toHaveBeenCalledWith(t.wc,params.linkURL,false)
  const copy=menu.items.find(item=>item.label==='Copy link')!.click as ()=>void
  copy();expect(links.copy).toHaveBeenCalledExactlyOnceWith(t.wc,params.linkURL)
  t.wc.emit('did-start-loading');copy();expect(links.copy).toHaveBeenCalledTimes(1)
  t.wc.emit('context-menu',{}, {...params,linkURL:'javascript:alert(1)'})
  expect(menu.items.find(item=>item.label==='Copy link')).toBeUndefined();editing.dispose()
})
it('never lets agent-driven input open the clipboard read window or grant clipboard writes',()=>{
  vi.useFakeTimers()
  try {
    const t=setup(),editing=new BrowserEditing();register(editing,t)
    const check=t.wc.session.setPermissionCheckHandler.mock.calls[0][0]
    // A real gesture, then agent input: the person's gesture is dropped and the agent's never counts.
    t.wc.emit('before-mouse-event',{}, {type:'mouseUp'});expect(check(t.wc,'clipboard-read','https://example.com',details)).toBe(true)
    const done=editing.agent(t.wc as unknown as WebContents)
    expect(check(t.wc,'clipboard-read','https://example.com',details)).toBe(false)
    t.wc.emit('before-mouse-event',{}, {type:'mouseUp'})
    t.wc.emit('before-input-event',{preventDefault:vi.fn()},{type:'keyDown',key:'a',meta:false,control:false,alt:false,shift:false})
    expect(check(t.wc,'clipboard-sanitized-write','https://example.com',details)).toBe(false)
    const paste={preventDefault:vi.fn()};t.wc.emit('before-input-event',paste,{type:'keyDown',key:'v',meta:process.platform==='darwin',control:process.platform!=='darwin',alt:false,shift:false})
    expect(t.wc.paste).not.toHaveBeenCalled()
    done()
    // Late synthetic events within the grace period still do not count.
    t.wc.emit('before-mouse-event',{}, {type:'mouseUp'})
    expect(check(t.wc,'clipboard-read','https://example.com',details)).toBe(false)
    vi.advanceTimersByTime(2000)
    expect(check(t.wc,'clipboard-read','https://example.com',details)).toBe(false)
    expect(check(t.wc,'clipboard-sanitized-write','https://example.com',details)).toBe(true)
    t.wc.emit('before-mouse-event',{}, {type:'mouseUp'});expect(check(t.wc,'clipboard-read','https://example.com',details)).toBe(true)
    editing.dispose()
  } finally {vi.useRealTimers()}
})
