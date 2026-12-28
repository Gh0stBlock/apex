// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {beforeEach,expect,it,vi} from 'vitest'
import {SidebarAccounts} from '../../src/renderer/src/components/SidebarAccounts'

const mocks=vi.hoisted(()=>({state:{} as any,toggle:vi.fn(),open:vi.fn(),setFullQuota:vi.fn(),language:'en' as 'en'|'fr'}))
vi.mock('../../src/renderer/src/store',()=>({getState:()=>({prefs:{language:mocks.language}}),useApp:(select:any)=>select(mocks.state),setSidebarAccountsCollapsed:mocks.toggle,openAccounts:mocks.open,setFullQuota:mocks.setFullQuota}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:mocks.language,t:(fr:string,en?:string)=>mocks.language==='en'?(en ?? (fr==='Comptes'?'Accounts':fr)):fr})}))
const dom = useDomHost()
const render=()=>act(async()=>dom.root.render(<SidebarAccounts/>))
beforeEach(()=>{mocks.language='en';mocks.state={prefs:{},accounts:[{id:'fixture',label:'Fixture account',letter:'F',color:'#788C5D',loggedIn:true,usage:{fiveHour:{utilization:.62,resetsAt:9999999999}}}]}
  mocks.toggle.mockReset().mockImplementation(async(value:boolean)=>{mocks.state.prefs={...mocks.state.prefs,sidebarAccountsCollapsed:value}});mocks.open.mockClear();mocks.setFullQuota.mockReset().mockResolvedValue(undefined)})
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
it('toggles Use full quota for up to 24 h, shows the end time in EN and FR while active, and treats expired values as off',async()=>{
  const now=Date.now()
  // Fresh profile: unchecked, no end time shown.
  mocks.state.prefs={sidebarAccountsCollapsed:false}
  await render()
  const sw=()=>dom.host.querySelector<HTMLInputElement>('.accounts-full-quota input[role="switch"]')!
  expect(sw().checked).toBe(false)
  expect(dom.host.querySelector('.accounts-full-quota')?.textContent).toBe('Use full quota')
  expect(dom.host.querySelector('.accounts-full-quota-until')).toBeNull()

  await act(async()=>sw().click())
  expect(mocks.setFullQuota).toHaveBeenCalledExactlyOnceWith(true)

  // Active state: checked and displays end time in EN and FR.
  mocks.state.prefs={sidebarAccountsCollapsed:false,fullQuotaUntil:now+2*3_600_000}
  await render()
  expect(sw().checked).toBe(true)
  expect(dom.host.querySelector('.accounts-full-quota-until')?.textContent).toMatch(/^until /)
  mocks.language='fr'
  await render()
  expect(dom.host.querySelector('.accounts-full-quota')?.textContent).toContain('Utiliser tout le quota')
  expect(dom.host.querySelector('.accounts-full-quota-until')?.textContent).toMatch(/^jusqu’à /)

  // Folded: the header still says that the margins are off, and until when.
  mocks.state.prefs={sidebarAccountsCollapsed:true,fullQuotaUntil:now+2*3_600_000}
  await render()
  expect(dom.host.querySelector('.accounts-head .accounts-full-quota-on')?.textContent).toMatch(/^100 % · \d{2}:\d{2}Utiliser tout le quota jusqu’à /)
  mocks.state.prefs={sidebarAccountsCollapsed:false,fullQuotaUntil:now+2*3_600_000}
  await render()
  expect(dom.host.querySelector('.accounts-full-quota-on')).toBeNull()

  // Turn off; a past end time renders as off.
  mocks.setFullQuota.mockClear()
  await act(async()=>sw().click())
  expect(mocks.setFullQuota).toHaveBeenCalledExactlyOnceWith(false)
  mocks.state.prefs={sidebarAccountsCollapsed:false,fullQuotaUntil:now-1_000}
  await render()
  expect(sw().checked).toBe(false)
  expect(dom.host.querySelector('.accounts-full-quota-until')).toBeNull()
})
it('turns Use full quota off by itself at its end time, however far away it was',async()=>{
  vi.useFakeTimers()
  try {
    mocks.state.prefs={sidebarAccountsCollapsed:false,fullQuotaUntil:Date.now()+150_000}
    await render()
    const sw=()=>dom.host.querySelector<HTMLInputElement>('.accounts-full-quota input[role="switch"]')!
    await act(async()=>vi.advanceTimersByTimeAsync(149_000));expect(sw().checked).toBe(true)
    await act(async()=>vi.advanceTimersByTimeAsync(2_000));expect(sw().checked).toBe(false)
    expect(dom.host.querySelector('.accounts-full-quota-until')).toBeNull();expect(vi.getTimerCount()).toBe(0)
  } finally {vi.useRealTimers()}
})
