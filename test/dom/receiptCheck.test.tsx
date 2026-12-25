// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {expect,it,vi} from 'vitest'
import {ItemView} from '../../src/renderer/src/components/Items'
import {clearSentImagePreviews,rememberSentImagePreviews} from '../../src/renderer/src/sentImagePreviews'

vi.mock('../../src/renderer/src/store',()=>({toast:vi.fn(),api:{}}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr}),translate:(fr:string)=>fr}))
vi.mock('../../src/renderer/src/components/Markdown',()=>({Markdown:()=>null}))
const dom = useDomHost()

it('offers a read-only receipt check, disables repeated checks and retains uncertainty until canonical data changes',async()=>{
  let finish!:()=>void
  const onCheck=vi.fn(()=>new Promise<void>(resolve=>{finish=resolve}))
  const item={id:'photo',kind:'user' as const,text:'Photo follow-up',delivery:'unconfirmed' as const}
  await act(async()=>dom.root.render(<ItemView item={item} onCheckDelivery={onCheck}/>))
  const button=dom.host.querySelector<HTMLButtonElement>('.message-check-delivery')!
  expect(button.textContent).toBe('Check receipt')
  await act(async()=>button.click())
  expect(onCheck).toHaveBeenCalledTimes(1);expect(button.disabled).toBe(true)
  await act(async()=>button.click());expect(onCheck).toHaveBeenCalledTimes(1)
  await act(async()=>finish())
  expect(dom.host.textContent).toContain('Send unconfirmed')
  await act(async()=>dom.root.render(<ItemView item={{...item,delivery:'sent'}} onCheckDelivery={onCheck}/>))
  expect(dom.host.querySelector('.message-check-delivery')).toBeNull()
  expect(dom.host.textContent).not.toContain('Send unconfirmed')
})

it('shows a normal wait as one word and offers the check only when the wait is abnormal',async()=>{
  vi.useFakeTimers()
  try {
    const onCheck=vi.fn(async()=>{}),item={id:'late',kind:'user' as const,text:'Is it sent?',delivery:'queued' as const,timestamp:Date.now()}
    const render=(engine:'working'|'waiting'|'idle')=>act(async()=>dom.root.render(<ItemView item={item} engine={engine} onCheckDelivery={onCheck}/>))
    const status=()=>dom.host.querySelector('[role="status"]')?.textContent,button=()=>dom.host.querySelector('.message-check-delivery')
    const pass=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms)})
    await render('working')
    expect(status()).toBe('Waiting');expect(button()).toBeNull()
    await pass(4*60_000);expect(status()).toBe('Waiting')
    // The turn ended: the engine is about to read it, so the wait starts again, and it is short.
    await render('idle');expect(status()).toBe('Waiting')
    await pass(21_000);expect(status()).toBe('Waiting for the engine to acknowledge this message');expect(button()).not.toBeNull()
    // Waiting for the user has no limit.
    await render('waiting');await pass(60*60_000);expect(status()).toBe('Waiting');expect(button()).toBeNull()
    await render('working');await pass(5*60_000+100);expect(button()).not.toBeNull()
    expect(onCheck).not.toHaveBeenCalled()
  } finally {vi.useRealTimers()}
})

it('renders sent image previews immediately before native echo and swaps cleanly once apex-image loads',async()=>{
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const id='msg-preview-1'
  const canonicalUrl=`apex-image://local/${'a'.repeat(64)}`
  let preload: {src:string;onload?:()=>void}|undefined
  const OriginalImage=globalThis.Image
  vi.stubGlobal('Image',class {
    src=''
    onload?:()=>void
    constructor(){preload=this}
  })
  try {
    rememberSentImagePreviews(id,[{mediaType:'image/png',base64:png}])
    await act(async()=>dom.root.render(<ItemView item={{id,kind:'user',text:'Screenshot',images:1,delivery:'queued'}}/>))
    const optimisticImg=dom.host.querySelector<HTMLImageElement>('.message-images img')!
    expect(optimisticImg).not.toBeNull()
    expect(optimisticImg.src).toBe(`data:image/png;base64,${png}`)
    expect(optimisticImg.width).toBe(1)
    expect(optimisticImg.height).toBe(1)
    expect(dom.host.querySelector('.attach-note')).toBeNull()

    // Canonical user echo keeps showing the local preview until apex-image finishes loading.
    await act(async()=>dom.root.render(<ItemView item={{id,kind:'user',text:'Screenshot',images:1,attachments:[{url:canonicalUrl,width:1,height:1}],delivery:'sent'}}/>))
    expect(dom.host.querySelector<HTMLImageElement>('.message-images img')!.src).toBe(`data:image/png;base64,${png}`)
    expect(preload?.src).toBe(canonicalUrl)

    await act(async()=>{preload?.onload?.()})
    expect(dom.host.querySelector<HTMLImageElement>('.message-images img')!.src).toBe(canonicalUrl)

    // Untrusted attachment URLs are still rejected when no local send preview exists.
    await act(async()=>dom.root.render(<ItemView item={{id:'untrusted',kind:'user',text:'Bad',images:1,attachments:[{url:'https://evil.example/a.png',width:10,height:10}]}}/>))
    expect(dom.host.querySelector('.message-images img')).toBeNull()
    expect(dom.host.querySelector('.attach-note')?.textContent).toContain('1 image')
  } finally {
    clearSentImagePreviews(id)
    vi.stubGlobal('Image',OriginalImage)
  }
})
