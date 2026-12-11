// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {beforeEach,expect,it,vi} from 'vitest'
import {SidebarAccounts} from '../../src/renderer/src/components/SidebarAccounts'

const mocks=vi.hoisted(()=>({state:{} as any,toggle:vi.fn(),open:vi.fn()}))
vi.mock('../../src/renderer/src/store',()=>({useApp:(select:any)=>select(mocks.state),setSidebarAccountsCollapsed:mocks.toggle,openAccounts:mocks.open,api:{}}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? (fr==='Comptes'?'Accounts':fr)})}))
const dom = useDomHost()
const render=()=>act(async()=>dom.root.render(<SidebarAccounts/>))
beforeEach(()=>{mocks.state={prefs:{},accounts:[{id:'fixture',label:'Fixture account',letter:'F',color:'#788C5D',loggedIn:true,usage:{fiveHour:{utilization:.62,resetsAt:9999999999}}}]}
  mocks.toggle.mockReset().mockImplementation(async(value:boolean)=>{mocks.state.prefs={sidebarAccountsCollapsed:value}});mocks.open.mockClear()})
it('starts compact, exposes the count and reveals the original account controls without nesting buttons',async()=>{
  await render()
  const toggle=dom.host.querySelector<HTMLButtonElement>('.accounts-head')!,details=dom.host.querySelector<HTMLElement>('#sidebar-account-details')!
  expect(toggle.getAttribute('aria-expanded')).toBe('false');expect(toggle.getAttribute('aria-controls')).toBe(details.id);expect(details.hidden).toBe(true)
  expect(dom.host.querySelector('.accounts-count')?.textContent).toBe('1')
  await act(async()=>toggle.click());await render()
  expect(details.hidden).toBe(false);expect(toggle.getAttribute('aria-expanded')).toBe('true');expect(details.textContent).toContain('Fixture account');expect(details.textContent).toContain('62 %')
  const badge=details.querySelector<HTMLElement>('.account-line .badge')!
  expect(badge.querySelector('img')?.alt).toBe('Anthropic · Claude')
  expect(badge.style.background).toBe('rgb(120, 140, 93)')
  await act(async()=>dom.host.querySelector<HTMLButtonElement>('.accounts-button')!.click());expect(mocks.open).toHaveBeenCalledExactlyOnceWith(true)
  expect(dom.host.querySelector('button button')).toBeNull()
  await act(async()=>toggle.click());await render();expect(details.hidden).toBe(true)
})
it('offers account management even when the list is empty',async()=>{
  mocks.state={prefs:{sidebarAccountsCollapsed:false},accounts:[]};await render()
  expect(dom.host.querySelector('.accounts-count')?.textContent).toBe('0');expect(dom.host.textContent).toContain('Add an account')
  await act(async()=>dom.host.querySelector<HTMLButtonElement>('.accounts-button')!.click());expect(mocks.open).toHaveBeenCalledExactlyOnceWith(true)
})
