// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {beforeEach,expect,it,vi} from 'vitest'
import {Markdown} from '../../src/renderer/src/components/Markdown'
import {ItemView} from '../../src/renderer/src/components/Items'

const mocks=vi.hoisted(()=>({open:vi.fn(async(_value:string)=>{}),external:vi.fn(async()=>{}),toast:vi.fn()}))
vi.mock('../../src/renderer/src/store',()=>({openConversationLink:mocks.open,toast:mocks.toast,api:{openExternal:mocks.external}}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr})}))
const dom = useDomHost()
beforeEach(()=>{mocks.open.mockReset().mockResolvedValue();mocks.external.mockClear();mocks.toast.mockClear();})
const render=(text:string)=>act(async()=>dom.root.render(<Markdown text={text}/>))

it('opens titled and bare references inside Apex and preserves a normal external link',async()=>{
  const url='apex://conversation/cx%3Aaccount%3Athread'
  await render(`[Feature review](${url}) and ${url}. [Docs](https://example.com)`)
  const links=[...dom.host.querySelectorAll<HTMLAnchorElement>('[data-conversation-id]')]
  expect(links).toHaveLength(2);expect(links[0].textContent).toBe('Feature review');expect(links[0].getAttribute('title')).toBe('Open this conversation in Apex')
  expect(mocks.open).not.toHaveBeenCalled()
  await act(async()=>links[0].click());await act(async()=>links[1].click())
  expect(mocks.open.mock.calls).toEqual([[url],[url]]);expect(mocks.external).not.toHaveBeenCalled()
  await act(async()=>dom.host.querySelector<HTMLAnchorElement>('a[href="https://example.com"]')!.click())
  expect(mocks.external).toHaveBeenCalledExactlyOnceWith('https://example.com')
})
it('keeps code and invalid destinations inert and surfaces a missing conversation honestly',async()=>{
  const url='apex://conversation/deleted'
  await render('`'+url+'`\n\n```text\n'+url+'\n```\n\n[Bad](apex://conversation/a?send=true)\n\n![Not an image]('+url+')')
  expect(dom.host.querySelector('[data-conversation-id]')).toBeNull();expect(mocks.open).not.toHaveBeenCalled()
  await render(`[Missing](${url})`);mocks.open.mockRejectedValueOnce(Error('Conversation not found on this Mac.'))
  await act(async()=>dom.host.querySelector<HTMLAnchorElement>('[data-conversation-id]')!.click())
  expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('Conversation not found on this Mac.');expect(mocks.external).not.toHaveBeenCalled()
})
it('makes copied bare links clickable in user messages without interpreting their other text as Markdown',async()=>{
  const url='apex://conversation/target',text=`**Keep this literal**\n${url}`
  await act(async()=>dom.root.render(<ItemView item={{id:'prompt',kind:'user',text}}/>))
  expect(dom.host.querySelector('strong')).toBeNull();expect(dom.host.textContent).toContain('**Keep this literal**')
  await act(async()=>dom.host.querySelector<HTMLAnchorElement>('[data-conversation-id]')!.click())
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith(url)
})
