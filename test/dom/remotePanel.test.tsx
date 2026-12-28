// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {expect,it,vi} from 'vitest'
import type {RemoteView} from '../../src/shared/remote'

const mocks=vi.hoisted(()=>{
  const state={view:null as unknown}
  const remote={state:vi.fn(async()=>state.view),onChange:vi.fn(()=>()=>{}),endPairing:vi.fn(async()=>state.view),setEnabled:vi.fn(),startPairing:vi.fn(),decidePairing:vi.fn(),revoke:vi.fn(),revokeAll:vi.fn(),reset:vi.fn(),chooseApnsKey:vi.fn(),tailscaleAction:vi.fn(async()=>state.view)}
  const openExternal=vi.fn(async()=>{})
  ;(globalThis as unknown as {window:{apexRemote:unknown;relais:{openExternal:typeof openExternal}}}).window.apexRemote=remote
  ;(globalThis as unknown as {window:{relais:{openExternal:typeof openExternal}}}).window.relais={openExternal}
  return {state,remote,openExternal}
})
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr}),translate:(value:string)=>value}))
const {RemotePanel}=await import('../../src/renderer/src/components/RemotePanel')

const view=(patch:Partial<RemoteView>):RemoteView=>({enabled:true,status:'on',host:'mac.tail.ts.net',pairing:{phase:'idle'},devices:[],pushConfigured:true,dictation:true,...patch})
const dom = useDomHost()
const render=async(v:RemoteView)=>{mocks.state.view=v;await act(async()=>dom.root.render(<RemotePanel/>))}
const watchdog=()=>dom.host.querySelector<HTMLElement>('[data-watchdog]')

it('dates each iPhone in the language of the app, not of the system',async()=>{
  const at=new Date(2026,11,1,15,5,9).getTime()
  await render(view({devices:[{id:'d',name:'iPhone',nodeId:'abcdefgh12',pairedAt:at,lastSeenAt:at}] as RemoteView['devices']}))
  expect(dom.host.querySelector('.remote-devices')?.textContent).toContain('paired 01/12/2026 · seen 01/12/2026, 15:05:09')
})

it('warns when the watchdog is not loaded while iPhone access is on, says so when it is, and stays quiet otherwise',async()=>{
  await render(view({watchdog:'missing'}))
  expect(watchdog()?.dataset.watchdog).toBe('missing')
  expect(watchdog()?.textContent).toContain('Login Items')
  await dom.remount()
  await render(view({watchdog:'ok'}))
  expect(watchdog()?.dataset.watchdog).toBe('ok')
  await dom.remount()
  await render(view({enabled:false,status:'off',watchdog:'missing'}))
  expect(watchdog()).toBeNull()
  await dom.remount()
  await render(view({}))
  expect(watchdog()).toBeNull()
})

it('shows contextual one-click Tailscale setup actions when waiting for Tailscale',async()=>{
  mocks.remote.tailscaleAction.mockClear()
  await render(view({status:'waiting-tailscale',host:undefined,tailscaleSetup:'not-installed'}))
  const card=dom.host.querySelector<HTMLElement>('[data-tailscale-setup]')
  expect(card?.dataset.tailscaleSetup).toBe('not-installed')
  const installBtn=[...card!.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent==='Install Tailscale')
  expect(installBtn).not.toBeUndefined()
  await act(async()=>installBtn!.click())
  expect(mocks.remote.tailscaleAction).toHaveBeenCalledWith('install-mac')

  await dom.remount()
  await render(view({status:'waiting-tailscale',host:undefined,tailscaleSetup:'no-magic-dns'}))
  const dnsCard=dom.host.querySelector<HTMLElement>('[data-tailscale-setup]')
  expect(dnsCard?.dataset.tailscaleSetup).toBe('no-magic-dns')
  const dnsBtn=[...dnsCard!.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent==='Enable MagicDNS')
  await act(async()=>dnsBtn!.click())
  expect(mocks.remote.tailscaleAction).toHaveBeenCalledWith('open-dns')

  await dom.remount()
  await render(view({status:'waiting-tailscale',host:undefined,tailscaleSetup:'needs-login'}))
  const loginCard=dom.host.querySelector<HTMLElement>('[data-tailscale-setup]')
  expect(loginCard?.dataset.tailscaleSetup).toBe('needs-login')
  const recheckBtn=[...loginCard!.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent==='Check again')
  await act(async()=>recheckBtn!.click())
  expect(mocks.remote.tailscaleAction).toHaveBeenCalledWith('recheck')
})

it('shows the TestFlight iPhone setup guide when ready with no paired devices and hides it once paired',async()=>{
  mocks.openExternal.mockClear()
  await render(view({status:'on',devices:[]}))
  const guide=dom.host.querySelector<HTMLDetailsElement>('[data-setup-guide]')
  expect(guide).not.toBeNull()
  expect(guide?.open).toBe(true)
  expect(dom.host.textContent).toContain('testflight.apple.com/join/bC5wg7WY')
  expect(dom.host.textContent).not.toContain('./iphone/setup-iphone.sh')
  expect(guide?.querySelector('svg.remote-qr-sm')).not.toBeNull()
  const tfBtn=[...guide!.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent?.includes('Open TestFlight'))
  expect(tfBtn).not.toBeUndefined()
  await act(async()=>tfBtn!.click())
  expect(mocks.openExternal).toHaveBeenCalledWith('https://testflight.apple.com/join/bC5wg7WY')

  await dom.remount()
  await render(view({status:'on',devices:[{id:'d1',name:'My iPhone',nodeId:'node123456',pairedAt:Date.now(),lastSeenAt:null}]}))
  expect(dom.host.querySelector('[data-setup-guide]')).toBeNull()
})
