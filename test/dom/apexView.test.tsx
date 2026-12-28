// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {beforeEach, expect, it, vi} from 'vitest'
import {Markdown} from '../../src/renderer/src/components/Markdown'

const ID = 'c'.repeat(40)
const mocks = vi.hoisted(() => ({register: vi.fn(), external: vi.fn(async () => {})}))
vi.mock('../../src/renderer/src/store', () => ({openCode: vi.fn(), api: {registerApexView: mocks.register, openExternal: mocks.external, mediaPreview: vi.fn()}, toast: vi.fn()}))
vi.mock('../../src/renderer/src/i18n', () => ({useI18n: () => ({language: 'en', t: (fr: string, en?: string) => en ?? fr})}))
const dom = useDomHost({ intersectionObserver: undefined })
const render = (text: string, streaming = false) => act(async () => dom.root.render(<Markdown text={text} streaming={streaming} />))
const VIEW = '```apex-view\n<canvas id="c"></canvas>\n<script>new Chart(c, {type: "bar"})</script>\n```'
const post = async (source: Window | null, data: unknown, origin = 'null') => act(async () => { window.dispatchEvent(new MessageEvent('message', {data, source, origin})) })
beforeEach(() => {mocks.register.mockReset().mockResolvedValue(ID); mocks.external.mockClear()})

it('renders a finished apex-view block in an opaque-origin sandbox served by Apex', async () => {
  await render(`Margins:\n\n${VIEW}\n\nDone.`)
  expect(mocks.register).toHaveBeenCalledExactlyOnceWith('<canvas id="c"></canvas>\n<script>new Chart(c, {type: "bar"})</script>')
  const frame = dom.host.querySelector('iframe')!
  expect(frame.getAttribute('src')).toBe(`apex-view://v/${ID}`)
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
  expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer')
  expect(dom.host.querySelector('pre')).toBeNull()
  expect(dom.host.textContent).toContain('Done.')
})

it('sizes the view from its own messages only, clamped, and opens web links only after a click in Apex', async () => {
  await render(VIEW)
  const frame = dom.host.querySelector('iframe')!
  const settle = () => act(async () => { await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))) })
  await post(frame.contentWindow, {apexView: {type: 'size', height: 333.2}}); await settle()
  expect(frame.style.height).toBe('334px')
  await post(window, {apexView: {type: 'size', height: 50}}); await settle()
  expect(frame.style.height).toBe('334px')
  // The view's opaque origin is "null": a message claiming another origin is ignored (P3-2).
  await post(frame.contentWindow, {apexView: {type: 'size', height: 700}}, 'https://evil.example'); await settle()
  expect(frame.style.height).toBe('334px')
  for (const height of [10, 20, 99999]) await post(frame.contentWindow, {apexView: {type: 'size', height}})
  await settle()
  expect(frame.style.height).toBe('1200px')
  await post(frame.contentWindow, {apexView: {type: 'open', url: 'javascript:alert(1)'}})
  await post(frame.contentWindow, {apexView: {type: 'open', url: 'file:///etc/passwd'}})
  expect(mocks.external).not.toHaveBeenCalled()
  expect(dom.host.querySelector('.apex-view-link')).toBeNull()
  for (let i = 0; i < 50; i++) await post(frame.contentWindow, {apexView: {type: 'open', url: `https://example.com/a?${i}`}})
  expect(mocks.external).not.toHaveBeenCalled()
  const link = dom.host.querySelector<HTMLButtonElement>('.apex-view-link')!
  expect(link.textContent).toBe('Open https://example.com/a ↗')
  // Inert right after the view changed its link (no hover-then-swap), clickable after the cooldown.
  expect(link.disabled).toBe(true)
  await act(async () => link.click())
  expect(mocks.external).not.toHaveBeenCalled()
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)) })
  expect(link.disabled).toBe(false)
  await act(async () => link.click())
  expect(mocks.external).toHaveBeenCalledExactlyOnceWith('https://example.com/a?49')
  expect(dom.host.querySelector('.apex-view-link')).toBeNull()
  await post(frame.contentWindow, {apexView: {type: 'error', message: 'Chart is not defined'}})
  expect(dom.host.querySelector('.apex-view-error')?.textContent).toContain('Chart is not defined')
})

it('waits for the closing fence while the reply streams, then renders', async () => {
  await render('Chart:\n\n```apex-view\n<p>half', true)
  expect(dom.host.querySelector('[role=status]')?.textContent).toBe('Preparing interactive view…')
  expect(mocks.register).not.toHaveBeenCalled()
  expect(dom.host.querySelector('iframe')).toBeNull()
  await render('Chart:\n\n```apex-view\n<p>whole</p>\n```', true)
  expect(mocks.register).toHaveBeenCalledExactlyOnceWith('<p>whole</p>')
  expect(dom.host.querySelector('iframe')).not.toBeNull()
})

it('keeps what is already on screen while the rest of the reply is written', async () => {
  const start = `First **words** and [a link](https://example.com).\n\n${VIEW}\n\n<details><summary>More</summary>\n\nInside\n\n</details>\n\n\`\`\`ts\nconst a = 1\n\`\`\`\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nLast`
  await render(start, true)
  const kept = ['p', 'a', 'iframe', 'details', '.code-block .copy', 'code.language-ts', 'table'].map(selector => dom.host.querySelector(selector)!)
  dom.host.querySelector('details')!.open = true
  window.getSelection()!.selectAllChildren(kept[0])
  const selected = window.getSelection()!.toString()
  for (const more of [' word', ' word and `code`', ' word and `code`\n\n- one\n- two']) await render(start + more, true)
  await render(`${start} word and \`code\`\n\n- one\n- two`)
  expect(dom.host.textContent).toContain('two')
  expect(kept.map(node => node && dom.host.contains(node))).toEqual(kept.map(() => true))
  expect(dom.host.querySelector('details')!.open).toBe(true)
  expect(window.getSelection()!.toString()).toBe(selected); expect(selected).toContain('First words')
  expect(mocks.register).toHaveBeenCalledTimes(1)
  window.getSelection()!.removeAllRanges()
})

it('renders an unclosed block of a finished reply instead of waiting forever', async () => {
  await render('```apex-view\n<p>tail</p>')
  expect(mocks.register).toHaveBeenCalledExactlyOnceWith('<p>tail</p>')
})

it('toggles the source, and registers again when going back to the view', async () => {
  await render(VIEW)
  await act(async () => dom.host.querySelector<HTMLButtonElement>('.apex-view-toggle')!.click())
  expect(dom.host.querySelector('iframe')).toBeNull()
  expect(dom.host.querySelector('.apex-view-code')?.textContent).toContain('new Chart')
  await act(async () => dom.host.querySelector<HTMLButtonElement>('.apex-view-toggle')!.click())
  expect(mocks.register).toHaveBeenCalledTimes(2)
  expect(dom.host.querySelector('iframe')?.getAttribute('src')).toBe(`apex-view://v/${ID}`)
})

it('shows the code when Apex refuses the view', async () => {
  mocks.register.mockReset().mockRejectedValue(new Error('View too large'))
  await render('```apex-view\n<p>other</p>\n```')
  expect(dom.host.textContent).toContain('View not shown: View too large')
  expect(dom.host.querySelector('.apex-view-code')?.textContent).toBe('<p>other</p>')
})

it('keeps only the first views of a reply live; the others run on click', async () => {
  await render(Array.from({length: 10}, (_, i) => `\`\`\`apex-view\n<p>${i}</p>\n\`\`\``).join('\n\n'))
  expect(dom.host.querySelectorAll('iframe')).toHaveLength(8)
  const run = dom.host.querySelectorAll<HTMLButtonElement>('.apex-view-run')
  expect(run).toHaveLength(2)
  await act(async () => run[0].click())
  expect(dom.host.querySelectorAll('iframe')).toHaveLength(9)
  expect(mocks.register).toHaveBeenLastCalledWith('<p>8</p>')
})

it('keeps a view inside a section that is still being written waiting', async () => {
  await render('<details><summary>Chart</summary>\n```apex-view\n<div>partial\n```\n', true)
  expect(dom.host.querySelector('details [role=status]')?.textContent).toBe('Preparing interactive view…')
  expect(mocks.register).not.toHaveBeenCalled()
})

it('keeps ordinary html code blocks as code', async () => {
  await render('```html\n<p>source</p>\n```')
  expect(mocks.register).not.toHaveBeenCalled()
  expect(dom.host.querySelector('pre')?.textContent).toBe('<p>source</p>\n')
})

it('renders collapsible sections with Markdown inside and keeps other raw HTML inert', async () => {
  await render('Answer.\n\n<details>\n<summary>Raw **data**</summary>\n\n- a\n- b\n\n</details>\n\n<details open><summary>Open</summary>\n\nVisible\n\n<details>\n<summary>Inner</summary>\n\nDeep\n\n</details>\n\n</details>\n\n<script>alert(1)</script>\n\n<b>bold?</b>')
  const sections = dom.host.querySelectorAll('details')
  expect(sections).toHaveLength(3)
  expect(sections[0].open).toBe(false)
  expect(sections[0].querySelector('summary')?.innerHTML).toBe('Raw <strong>data</strong>')
  expect([...sections[0].querySelectorAll('li')].map((li) => li.textContent)).toEqual(['a', 'b'])
  expect(sections[1].open).toBe(true)
  expect(sections[1].querySelector(':scope > details > summary')?.textContent).toBe('Inner')
  expect(sections[2].textContent).toContain('Deep')
  expect(dom.host.querySelector('script')).toBeNull()
  expect(dom.host.querySelector('b')).toBeNull()
})

it('closes a section still being written so its content stays visible', async () => {
  await render('<details><summary>Logs</summary>\n\nline one', true)
  expect(dom.host.querySelector('details summary')?.textContent).toBe('Logs')
  expect(dom.host.querySelector('details p')?.textContent).toBe('line one')
})
