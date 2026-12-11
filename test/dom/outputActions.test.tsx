// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {beforeEach,expect,it,vi} from 'vitest'
import {OutputActions} from '../../src/renderer/src/components/OutputActions'
const mocks=vi.hoisted(()=>({action:vi.fn(),toast:vi.fn()}))
vi.mock('../../src/renderer/src/store',()=>({api:{outputFileAction:mocks.action},toast:mocks.toast}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({t:(fr:string,en?:string)=>en ?? fr})}))
const dom = useDomHost()
beforeEach(()=>{mocks.action.mockReset();mocks.toast.mockReset();})
it('waits for the native image copy, blocks duplicate clicks and isolates image-preview clicks',async()=>{
  let finish!:(value:boolean)=>void;const outer=vi.fn()
  mocks.action.mockImplementation(()=>new Promise<boolean>(resolve=>{finish=resolve}))
  await act(async()=>dom.root.render(<div onClick={outer}><OutputActions target="/fixture/chart.png" image/></div>))
  expect(dom.host.querySelector('.output-actions')?.getAttribute('data-jarvis')).toBe('never')
  const copy=dom.host.querySelector<HTMLButtonElement>('[title="Copy image"]')!
  await act(async()=>{copy.click();copy.click()});expect(mocks.action).toHaveBeenCalledExactlyOnceWith('/fixture/chart.png','copyImage');expect(mocks.toast).not.toHaveBeenCalled();expect(outer).not.toHaveBeenCalled()
  await act(async()=>finish(true));expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('Image copied.','info')
})
it('does not claim a cancelled save succeeded and surfaces a failed output action',async()=>{
  mocks.action.mockResolvedValueOnce(false).mockRejectedValueOnce(Error('Cannot open file'))
  await act(async()=>dom.root.render(<OutputActions target="/fixture/report.pdf"/>))
  await act(async()=>dom.host.querySelector<HTMLButtonElement>('[title="Save a copy"]')!.click());expect(mocks.toast).not.toHaveBeenCalled()
  await act(async()=>dom.host.querySelector<HTMLButtonElement>('[title="Open original file"]')!.click());expect(mocks.toast).toHaveBeenCalledWith('Cannot open file')
})
it('keeps file actions out of generic voice clicks and refuses a disguised .terminal link (P2-14, P0-2)',async()=>{
  await act(async()=>dom.root.render(<OutputActions target="/fixture/report.pdf"/>))
  expect(dom.host.querySelector('.output-actions')!.getAttribute('data-jarvis')).toBe('never')
  await act(async()=>dom.root.render(<OutputActions target="/fixture/report.pdf#run.terminal"/>))
  expect(dom.host.querySelector('.output-actions')).toBeNull()
})
