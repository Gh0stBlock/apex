// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {beforeEach,expect,it,vi} from 'vitest'
import {UpdateControl} from '../../src/renderer/src/components/UpdateControl'
import {api,toast} from '../../src/renderer/src/store'
import {textDrafts} from '../../src/renderer/src/composerDrafts'

const mockUpdates = vi.hoisted(() => ({ current: { currentVersion:'0.5.11',availableVersion:'0.5.12',notes:[],installing:false,canInstall:true,channel:true as boolean | undefined } }))
vi.mock('../../src/renderer/src/store',()=>({api:{installUpdate:vi.fn(),checkUpdates:vi.fn(async()=>{})},toast:vi.fn(),useApp:(select:any)=>select({updates:mockUpdates.current})}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr})}))
const dom = useDomHost({ fakeTimers: true, restoreMocks: true })
beforeEach(()=>{vi.clearAllMocks();localStorage.clear()})
it('saves the visible text before requesting native confirmation and coalesces repeated Update clicks',async()=>{
  textDrafts.edit('new','Keep my long unsent request')
  let finish!:()=>void
  vi.mocked(api.installUpdate).mockImplementation(async()=>{
    expect(localStorage.getItem('apex.composer.v1.main.text')).toContain('Keep my long unsent request')
    await new Promise<void>(resolve=>{finish=resolve})
  })
  await act(async()=>dom.root.render(<UpdateControl/>))
  const button=dom.host.querySelector<HTMLButtonElement>('button')!
  await act(async()=>button.click())
  expect(api.installUpdate).toHaveBeenCalledExactlyOnceWith('0.5.12');expect(button.disabled).toBe(true)
  await act(async()=>button.click());expect(api.installUpdate).toHaveBeenCalledTimes(1)
  await act(async()=>finish())
  expect(button.disabled).toBe(false);expect(textDrafts.get('new').text).toBe('Keep my long unsent request')
})
it('does not request shutdown if the current window cannot save its text',async()=>{
  textDrafts.edit('new','Do not discard this request')
  vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw Error('Disk full')})
  await act(async()=>dom.root.render(<UpdateControl/>))
  await act(async()=>dom.host.querySelector<HTMLButtonElement>('button')!.click())
  expect(api.installUpdate).not.toHaveBeenCalled();expect(toast).toHaveBeenCalledWith(expect.stringContaining('Impossible d’enregistrer'))
  expect(textDrafts.get('new').text).toBe('Do not discard this request')
})
it('stops the 60s update poll interval when channel is false',async()=>{const prev = mockUpdates.current
  mockUpdates.current = { ...prev, availableVersion: undefined as any, channel: false }
  try {
    await act(async()=>dom.root.render(<UpdateControl/>))
    await act(async()=>vi.advanceTimersByTimeAsync(180_000))
    window.dispatchEvent(new Event('focus'))
    expect(api.checkUpdates).not.toHaveBeenCalled()
  } finally {
    mockUpdates.current = prev
    vi.useRealTimers()
  }
})
