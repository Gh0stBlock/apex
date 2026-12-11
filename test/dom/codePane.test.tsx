// @vitest-environment jsdom
import { act, useState } from 'react'
import { useDomHost } from './helpers'
import { beforeEach, expect, it, vi } from 'vitest'
import { CodePane } from '../../src/renderer/src/components/CodePane'
import type { CodeResult, CodeTarget } from '../../src/shared/codeReader'

const mocks = vi.hoisted(() => ({read: vi.fn(), reveal: vi.fn(async () => {}), open: vi.fn(), close: vi.fn(), toast: vi.fn()}))
vi.mock('../../src/renderer/src/store', () => ({api:{readCode:mocks.read, reveal:mocks.reveal}, openCode:mocks.open, closeCode:mocks.close, toast:mocks.toast, useApp:(select: (s: {convs: {}}) => unknown) => select({convs:{}})}))
vi.mock('../../src/renderer/src/i18n', () => ({useI18n:() => ({t:(fr: string, en?: string) => en ?? fr})}))
const dom = useDomHost()
beforeEach(() => {vi.resetAllMocks()
})

const show = (target: CodeTarget) => act(async () => dom.root.render(<CodePane sessionId="active" cwd="/project" target={target}/>))
const click = async (selector: string) => act(async () => dom.host.querySelector<HTMLButtonElement>(selector)!.click())

it('recovers from the initial read error and browses nested source files in place', async () => {
  mocks.read.mockRejectedValueOnce(Error('offline')).mockImplementation(async (_id: string, path: string) =>
    path === 'src/main.ts' ? {kind:'file', text:'export const safe = "<script>text</script>"'} :
    {kind:'directory', entries:[path ? {directory:false, name:'main.ts'} : {directory:true, name:'src'}], limited:false})
  function Harness() {
    const [target, setTarget] = useState<CodeTarget>({kind:'path', path:''})
    mocks.open.mockImplementation((_id, target) => setTarget(target))
    return <CodePane sessionId="active" cwd="/project" target={target}/>
  }
  await act(async () => dom.root.render(<Harness/>))
  expect(dom.host.textContent).toContain('could not be read')
  await click('[aria-label="Refresh"]')
  await click('.code-entries button')
  await click('.code-entries button')
  expect(dom.host.querySelector('.syntax-keyword')).toBeTruthy()
  expect(dom.host.querySelector('.code-lines code')?.textContent).toBe('export const safe = "<script>text</script>"')
  expect(dom.host.querySelector('script')).toBeNull()
  await click('[aria-label="Parent folder"]')
  expect(dom.host.querySelector('.code-location')?.textContent).toContain('src')
  expect(mocks.read.mock.calls.at(-1)).toEqual(['active', 'src'])
})

it('discards a late file result and searches across numbered pages of a message snippet', async () => {
  let resolve!: (value: CodeResult) => void
  mocks.read.mockImplementationOnce(() => new Promise(done => {resolve = done}))
  await show({kind:'path', path:'old.ts'})
  const lines = Array.from({length:205}, (_, i) => i === 203 ? 'needle here' : 'sample')
  await show({kind:'snippet', text:lines.join('\n')})
  await act(async () => resolve({kind:'file', text:'obsolete'}))
  expect(dom.host.textContent).not.toContain('obsolete')
  expect(mocks.read).toHaveBeenCalledTimes(1)
  const input = dom.host.querySelector('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'needle')
    input.dispatchEvent(new Event('input', {bubbles:true}))
  })
  expect(dom.host.querySelector('.current-line')?.getAttribute('data-number')).toBe('204')
  expect(dom.host.querySelector('mark')?.textContent).toBe('needle')
  await click('[aria-label="Close code"]')
  expect(mocks.close).toHaveBeenCalledOnce()
})

it('opens the page containing a referenced source line', async () => {
  mocks.read.mockResolvedValue({kind:'file', text:Array.from({length:205}, (_, i) => String(i + 1)).join('\n')})
  await show({kind:'path', path:'notes.txt', line:202})
  expect(dom.host.querySelector('.current-line code')?.textContent).toBe('202')
  expect(dom.host.querySelectorAll('.source-line')).toHaveLength(5)
})

it('highlights all search matches on the same line and supports Copy path and Show in Finder', async () => {
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  mocks.read.mockResolvedValue({kind:'file', text:'foo bar foo baz FOO'})
  await show({kind:'path', path:'src/app.ts'})
  const input = dom.host.querySelector('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'foo')
    input.dispatchEvent(new Event('input', {bubbles:true}))
  })
  expect([...dom.host.querySelectorAll('mark')].map(m => m.textContent)).toEqual(['foo', 'foo', 'FOO'])
  await click('[aria-label="Copy path"]')
  expect(writeText).toHaveBeenCalledExactlyOnceWith('/project/src/app.ts')
  await click('[aria-label="Show in Finder"]')
  expect(mocks.reveal).toHaveBeenCalledExactlyOnceWith('/project/src/app.ts')
})
