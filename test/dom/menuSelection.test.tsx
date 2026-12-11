// @vitest-environment jsdom
import {act,useState} from 'react'
import {flushSync} from 'react-dom'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {ContextMenu,Picker} from '../../src/renderer/src/components/Menu'

let root:Root,host:HTMLDivElement
const click=(element:Element)=>element.dispatchEvent(new MouseEvent('click',{bubbles:true}))
// Native browser capture/bubble listeners have a rendering boundary between them. Force that boundary
// in the in-memory DOM too: unmounting in capture must not swallow the option's later selection handler.
const checkpoint=()=>flushSync(()=>{})
beforeEach(()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.stubGlobal('ResizeObserver',class {observe(){} disconnect(){}})
  Object.defineProperty(HTMLElement.prototype,'scrollIntoView',{configurable:true,value:vi.fn()})
  host=document.createElement('div');document.body.append(host);root=createRoot(host)
})
afterEach(async()=>{
  document.body.removeEventListener('click',checkpoint,true)
  await act(async()=>root.unmount())
  host.remove();vi.unstubAllGlobals()
})

describe('Real picker event ordering',()=>{
  it('applies an account choice before the portal unmounts, including clicks on nested labels',async()=>{
    const onChange=vi.fn()
    await act(async()=>root.render(<Picker value="codex" title="Account" trigger="ChatGPT" options={[{value:'codex',label:'ChatGPT'},{value:'claude',label:<span>Claude</span>}]} onChange={onChange}/>))
    const trigger=host.querySelector('button')!
    await act(async()=>{trigger.focus();click(trigger)})
    document.body.addEventListener('click',checkpoint,true)
    const option=document.querySelector('[role="option"][data-value="claude"] .popover-item-label span')!
    await act(async()=>{click(option)})
    expect(onChange).toHaveBeenCalledExactlyOnceWith('claude')
    expect(document.querySelector('[role="listbox"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })
  it('executes a context action before closing its menu',async()=>{
    const calls:string[]=[]
    function Harness() {
      const [open,setOpen]=useState(true)
      return open?<ContextMenu x={20} y={20} actions={[{label:'Collapse group',onSelect:()=>{calls.push('action')}}]} onClose={()=>{calls.push('close');setOpen(false)}}/>:null
    }
    await act(async()=>root.render(<Harness/>))
    document.body.addEventListener('click',checkpoint,true)
    await act(async()=>{click(document.querySelector('[role="menuitem"]')!)})
    expect(calls).toEqual(['action','close'])
    expect(document.querySelector('[role="menu"]')).toBeNull()
  })
  it('closes a current-value choice without applying it again',async()=>{
    const onChange=vi.fn()
    await act(async()=>root.render(<Picker value="claude" title="Account" trigger="Claude" options={[{value:'claude',label:'Claude'}]} onChange={onChange}/>))
    await act(async()=>{click(host.querySelector('button')!)})
    await act(async()=>{click(document.querySelector('[role="option"]')!)})
    expect(onChange).not.toHaveBeenCalled();expect(document.querySelector('[role="listbox"]')).toBeNull()
  })
  it('keeps disabled choices inert and applies a keyboard-focused enabled choice once',async()=>{
    const onChange=vi.fn()
    await act(async()=>root.render(<Picker value="codex" title="Account" trigger="ChatGPT" options={[{value:'codex',label:'ChatGPT'},{value:'offline',label:'Offline Claude',disabled:true},{value:'claude',label:'Claude'}]} onChange={onChange}/>))
    await act(async()=>{click(host.querySelector('button')!)})
    document.body.addEventListener('click',checkpoint,true)
    await act(async()=>document.querySelector<HTMLButtonElement>('[data-value="offline"]')!.click())
    expect(onChange).not.toHaveBeenCalled();expect(document.querySelector('[role="listbox"]')).not.toBeNull()
    await act(async()=>{document.activeElement!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}))})
    expect(document.activeElement?.getAttribute('data-value')).toBe('claude')
    await act(async()=>{(document.activeElement as HTMLButtonElement).click()})
    expect(onChange).toHaveBeenCalledExactlyOnceWith('claude')
    expect(document.querySelector('[role="listbox"]')).toBeNull()
  })
  it('heads a group of options once, and arrow keys move across the heading',async()=>{
    const onChange=vi.fn()
    await act(async()=>root.render(<Picker value="fable" title="Model" trigger="Fable 5.2" options={[{value:'fable',label:'Fable 5.2'},{value:'claude-fable-5-1',label:'Fable 5.1',section:'Previous versions'},{value:'claude-opus-4-8',label:'Opus 4.8',section:'Previous versions'}]} onChange={onChange}/>))
    await act(async()=>{click(host.querySelector('button')!)})
    expect([...document.querySelectorAll('.popover-section')].map(node=>node.textContent)).toEqual(['Previous versions'])
    await act(async()=>{document.activeElement!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}))})
    expect(document.activeElement?.getAttribute('data-value')).toBe('claude-fable-5-1')
  })
})
