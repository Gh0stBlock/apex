// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {expect,it,vi} from 'vitest'
import {BrowserFindBar} from '../../src/renderer/src/components/BrowserFindBar'
import {BrowserDownloadList} from '../../src/renderer/src/components/BrowserDownloadList'
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({t:(fr:string,en?:string)=>en ?? fr})}))
const dom = useDomHost({ fakeTimers: true })
it('finds typed text, moves backwards with Shift+Enter and closes with Escape',async()=>{const command=vi.fn(async()=>{})
  await act(async()=>dom.root.render(<BrowserFindBar find={{query:'',matches:0,active:0,searching:false}} command={command}/>))
  const input=dom.host.querySelector('input')!
  expect(document.activeElement).toBe(input)
  await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'Acme');input.dispatchEvent(new Event('input',{bubbles:true}))})
  await act(async()=>vi.advanceTimersByTimeAsync(130));expect(command).toHaveBeenLastCalledWith({kind:'find',query:'Acme'})
  await act(async()=>input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',shiftKey:true,bubbles:true,cancelable:true})))
  expect(command).toHaveBeenLastCalledWith({kind:'find',query:'Acme',next:true,forward:false})
  await act(async()=>input.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true})))
  expect(command).toHaveBeenLastCalledWith({kind:'stopFind'})
})
it('does not invent download percentages and sends actions for the exact completed file',async()=>{
  const action=vi.fn()
  await act(async()=>dom.root.render(<BrowserDownloadList action={action} downloads={[{id:'download',name:'report.pdf',received:100,total:0,state:'progressing',paused:false}]}/>))
  expect(dom.host.querySelector('progress')).toBeNull()
  await act(async()=>dom.root.render(<BrowserDownloadList action={action} downloads={[{id:'download',name:'report.pdf',received:100,total:100,state:'completed',paused:false}]}/>))
  const open=[...dom.host.querySelectorAll('button')].find(button=>button.textContent==='Open')!
  await act(async()=>open.click());expect(action).toHaveBeenCalledExactlyOnceWith('download','open')
})
