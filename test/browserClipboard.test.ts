import {expect,it} from 'vitest'
import {browserClipboardPermission,browserEditShortcut,clipboardOrigin,type BrowserClipboardContext} from '../src/shared/browserClipboard'
const context:BrowserClipboardContext={active:true,frame:'frame-1',frameUrl:'https://example.com/editor',requestUrl:'https://example.com/editor',requestOrigin:'https://example.com'}
it('permits sanitized writes from the active focused origin, not broad or background clipboard access',()=>{
  expect(browserClipboardPermission('clipboard-sanitized-write',context)).toBe(true)
  for(const changed of [{active:false},{requestUrl:'https://other.example/'},{requestOrigin:'https://other.example'},{frameUrl:'http://insecure.example'}])expect(browserClipboardPermission('clipboard-sanitized-write',{...context,...changed})).toBe(false)
  for(const permission of ['media','geolocation','notifications','deprecated-sync-clipboard-read','clipboard-write'])expect(browserClipboardPermission(permission,context)).toBe(false)
})
it('requires a recent native gesture in the focused frame for website paste/read buttons',()=>{
  expect(browserClipboardPermission('clipboard-read',context,10000)).toBe(false)
  const gesture={at:9000,frame:'frame-1',origin:'https://example.com'}
  expect(browserClipboardPermission('clipboard-read',{...context,gesture},10000)).toBe(true)
  expect(browserClipboardPermission('clipboard-read',{...context,gesture},15000)).toBe(false)
  expect(browserClipboardPermission('clipboard-read',{...context,gesture:{...gesture,frame:'other-frame'}},10000)).toBe(false)
  expect(browserClipboardPermission('clipboard-read',{...context,gesture:{...gesture,origin:'https://other.example'}},10000)).toBe(false)
})
it('recognizes secure website and loopback preview origins without granting file or privileged schemes',()=>{
  for(const url of ['https://example.com','http://localhost:3000','http://127.0.0.1:8080','http://[::1]:3000'])expect(clipboardOrigin(url)).toBeDefined()
  for(const url of ['file:///etc/passwd','javascript:alert(1)','https://user:pass@example.com','http://example.com','not an origin'])expect(clipboardOrigin(url)).toBeUndefined()
})
it('routes only standard copy/cut/paste keydown shortcuts and leaves composition or unrelated commands alone',()=>{
  const input={type:'keyDown',key:'v',meta:true,control:false,alt:false,shift:false}
  expect(browserEditShortcut(input,'darwin')).toBe('paste');expect(browserEditShortcut({...input,shift:true},'darwin')).toBe('pasteAndMatchStyle')
  expect(browserEditShortcut({...input,key:'c'},'darwin')).toBe('copy');expect(browserEditShortcut({...input,key:'x'},'darwin')).toBe('cut')
  for(const changed of [{type:'keyUp'},{isComposing:true},{alt:true},{key:'a'},{key:'c',shift:true}])expect(browserEditShortcut({...input,...changed},'darwin')).toBeUndefined()
  expect(browserEditShortcut({...input,meta:false,control:true},'linux')).toBe('paste')
})
