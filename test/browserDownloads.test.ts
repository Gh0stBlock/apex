import {EventEmitter} from 'node:events'
import {expect,it,vi} from 'vitest'
import {BrowserDownloads,downloadPath} from '../src/main/browserDownloads'
import {browserShortcut} from '../src/shared/browserControls'

function fakeItem(name='report.pdf') {
  let savePath=''
  return Object.assign(new EventEmitter(),{paused:false,state:'progressing',getFilename:()=>name,getReceivedBytes:()=>40,getTotalBytes:()=>100,getState(){return this.state},isPaused(){return this.paused},getSavePath:()=>savePath,setSavePath:vi.fn((path:string)=>{savePath=path}),canResume:()=>true,pause:vi.fn(),resume:vi.fn(),cancel:vi.fn()})
}
function setup(files:string[]=[]) {
  const session=new EventEmitter(),open=vi.fn(async()=>{}),reveal=vi.fn(),changed=vi.fn(),owner={} as any
  const service=new BrowserDownloads({folder:()=>'/fixture',exists:path=>files.includes(path),owner:contents=>contents===owner?'one':undefined,changed,open,reveal})
  service.register(session as any);service.register(session as any)
  const item=fakeItem()
  session.emit('will-download',{},item,owner)
  return {service,session,item,open,reveal,changed,owner,id:service.list('one')[0].id}
}
it('registers once, scopes controls to the origin conversation and ignores unknown contents',async()=>{
  const t=setup();expect(t.session.listenerCount('will-download')).toBe(1)
  expect(t.service.list('two')).toEqual([])
  await expect(t.service.action('two',t.id,'cancel')).rejects.toThrow('introuvable')
  expect(t.item.cancel).not.toHaveBeenCalled()
  const stray=fakeItem();t.session.emit('will-download',{},stray,{});expect(t.service.list('one')).toHaveLength(1)
  expect(stray.cancel).toHaveBeenCalledTimes(1);expect(stray.setSavePath).not.toHaveBeenCalled()
  t.service.dispose();expect(t.session.listenerCount('will-download')).toBe(0)
})
it('shows progress and exposes completed files only after an explicit open/reveal action',async()=>{
  const t=setup();expect(t.service.list('one')[0]).toMatchObject({received:40,total:100,state:'progressing'})
  await expect(t.service.action('one',t.id,'open')).rejects.toThrow()
  t.item.emit('done',{},'completed');expect(t.open).not.toHaveBeenCalled()
  await t.service.action('one',t.id,'open');expect(t.open).toHaveBeenCalledExactlyOnceWith('/fixture/report.pdf')
  await t.service.action('one',t.id,'reveal');expect(t.reveal).toHaveBeenCalledWith('/fixture/report.pdf')
  await t.service.action('one',t.id,'dismiss');expect(t.service.list('one')).toEqual([]);t.service.dispose()
})
it('handles cancellation/failure without claiming a completed file and removes native listeners',async()=>{
  const t=setup();await t.service.action('one',t.id,'cancel');expect(t.item.cancel).toHaveBeenCalledTimes(1)
  t.item.emit('done',{},'interrupted');expect(t.service.list('one')[0].state).toBe('failed')
  expect(t.item.listenerCount('updated')).toBe(0);await expect(t.service.action('one',t.id,'open')).rejects.toThrow();t.service.dispose()
})
it('saves straight into the Downloads folder, so no native Save panel ever waits for a person',()=>{
  const t=setup(['/fixture/report.pdf']);expect(t.item.setSavePath).toHaveBeenCalledExactlyOnceWith('/fixture/report (1).pdf')
  const twin=fakeItem();t.session.emit('will-download',{},twin,t.owner);expect(twin.setSavePath).toHaveBeenCalledWith('/fixture/report (2).pdf')
  // A drive-by download from contents no conversation owns (stray popup, unknown frame) is cancelled, never saved.
  const stray=fakeItem('stray.zip');t.session.emit('will-download',{},stray,{});expect(stray.setSavePath).not.toHaveBeenCalled();expect(stray.cancel).toHaveBeenCalledTimes(1)
  t.item.emit('done',{},'cancelled');const again=fakeItem();t.session.emit('will-download',{},again,t.owner);expect(again.setSavePath).toHaveBeenCalledWith('/fixture/report (1).pdf')
  t.service.dispose()
})
it('cancels a download it cannot place rather than falling back to the Save panel',()=>{
  const session=new EventEmitter(),service=new BrowserDownloads({folder:()=>{throw Error('no folder')},owner:()=>'one',changed:vi.fn(),open:vi.fn(),reveal:vi.fn()})
  service.register(session as any);const item=fakeItem();session.emit('will-download',{},item,{})
  expect(item.cancel).toHaveBeenCalledTimes(1);expect(item.setSavePath).not.toHaveBeenCalled();expect(service.list('one')).toEqual([])
})
it('derives a safe file name, numbered before the extension',()=>{
  const none=()=>false
  expect(downloadPath('/d','../../etc/passwd',none)).toBe('/d/passwd')
  expect(downloadPath('/d','..\\evil.sh',none)).toBe('/d/evil.sh')
  expect(downloadPath('/d','.hidden',none)).toBe('/d/hidden')
  expect(downloadPath('/d','',none)).toBe('/d/download')
  expect(downloadPath('/d','a:b\u0007.txt',none)).toBe('/d/a_b_.txt')
  expect(downloadPath('/d','Case.pdf',path=>path==='/d/Case.pdf')).toBe('/d/Case (1).pdf')
})
it('maps shortcuts without swallowing composition, keyup, alternate editing or modifier collisions',()=>{
  const key={type:'keyDown',key:'f',meta:true,control:false,shift:false,alt:false}
  expect(browserShortcut(key,'darwin')).toBe('find')
  for(const patch of [{type:'keyUp'},{isComposing:true},{alt:true},{control:true},{key:'v'}])expect(browserShortcut({...key,...patch},'darwin')).toBeUndefined()
  expect(browserShortcut({...key,key:'Tab',meta:false,control:true,shift:true},'darwin')).toBe('previous')
})
it('cancels downloads during unattended turns, past the burst budget and above the size cap',()=>{
  const session=new EventEmitter(),owner={} as any
  let unattended=true,now=0
  const service=new BrowserDownloads({folder:()=>'/fixture',exists:()=>false,owner:contents=>contents===owner?'one':undefined,changed:vi.fn(),open:vi.fn(),reveal:vi.fn(),allowed:()=>!unattended,now:()=>now})
  service.register(session as any)
  const first=fakeItem(),prevent=vi.fn();session.emit('will-download',{preventDefault:prevent},first,owner)
  expect(first.cancel).toHaveBeenCalledTimes(1);expect(prevent).toHaveBeenCalledTimes(1);expect(service.list('one')).toEqual([])
  unattended=false
  const huge=Object.assign(fakeItem('big.iso'),{getTotalBytes:()=>5*1024**3});session.emit('will-download',{},huge,owner);expect(huge.cancel).toHaveBeenCalledTimes(1)
  const items=Array.from({length:21},(_,n)=>fakeItem(`f${n}.txt`))
  for(const item of items)session.emit('will-download',{},item,owner)
  expect(items.slice(0,20).every(item=>item.cancel.mock.calls.length===0)).toBe(true);expect(items[20].cancel).toHaveBeenCalledTimes(1)
  now=11*60_000;const later=fakeItem('later.txt');session.emit('will-download',{},later,owner);expect(later.cancel).not.toHaveBeenCalled()
  service.dispose()
})
