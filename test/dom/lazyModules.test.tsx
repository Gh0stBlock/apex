// @vitest-environment jsdom
import {act,useState} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {DEFAULT_MODULES} from '../../src/shared/modules'
import type {Prefs} from '../../src/shared/types'

let host:HTMLDivElement,root:Root
beforeEach(()=>{vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);host=document.createElement('div');document.body.append(host);root=createRoot(host)})
afterEach(async()=>{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();vi.restoreAllMocks()})
const deferred=<T,>()=>{let resolve!:(value:T)=>void,reject!:(error:unknown)=>void;const promise=new Promise<T>((ok,fail)=>{resolve=ok;reject=fail});return {promise,resolve,reject}}
function Counter({label}:{label:string}) {
  const [count,setCount]=useState(0)
  return <button type="button" onClick={()=>setCount(value=>value+1)}>{label} {count}</button>
}

it('renders a preloaded module in the first frame, without a fallback frame',async()=>{
  const {lazyModule}=await import('../../src/renderer/src/components/lazyModules')
  const Module=lazyModule(async()=>Counter)
  await Module.preload()
  act(()=>root.render(<Module label="Ready"/>))
  expect(host.textContent).toBe('Ready 0')
})

it('shows nothing until a cold module loads, then keeps the mounted instance and its state across renders',async()=>{
  const {lazyModule}=await import('../../src/renderer/src/components/lazyModules')
  const load=deferred<typeof Counter>(),loader=vi.fn(()=>load.promise),Module=lazyModule(loader)
  act(()=>root.render(<Module label="Cold"/>))
  expect(host.textContent).toBe('')
  await act(async()=>load.resolve(Counter))
  expect(host.textContent).toBe('Cold 0')
  await act(async()=>host.querySelector('button')!.click())
  await act(async()=>root.render(<Module label="Again"/>))
  expect(host.textContent).toBe('Again 1')
  await Module.preload();expect(loader).toHaveBeenCalledOnce()
})

it('leaves only the module out when its code fails to load, and lets a later preload retry',async()=>{
  const {lazyModule}=await import('../../src/renderer/src/components/lazyModules')
  vi.spyOn(console,'error').mockImplementation(()=>undefined)
  const loader=vi.fn().mockRejectedValueOnce(Error('chunk missing')).mockResolvedValue(Counter),Module=lazyModule<{label:string}>(loader)
  await act(async()=>root.render(<><span>Window</span><Module label="Broken"/></>))
  expect(host.textContent).toBe('Window')
  await expect(Module.preload()).resolves.toBe(Counter)
  expect(loader).toHaveBeenCalledTimes(2)
})

it('preloads nothing on a fresh profile, only the modules enabled at boot otherwise, and never rejects',async()=>{
  const lazy=await import('../../src/renderer/src/components/lazyModules')
  const all=[lazy.DeliveryBar,lazy.JarvisButton,lazy.JarvisBar,lazy.JarvisSettings,lazy.GitHubBridgeButton,lazy.DesignButton,lazy.DesignPalette,lazy.DesignPage,lazy.ApexChatsButton,lazy.RemotePanel]
  const spies=all.map(module=>vi.spyOn(module,'preload').mockResolvedValue(undefined))
  const called=()=>{const list=all.filter((_,index)=>spies[index].mock.calls.length>0);for(const spy of spies)spy.mockClear();return list}
  const prefs=(modules:Partial<typeof DEFAULT_MODULES>)=>({modules:{...DEFAULT_MODULES,...modules}}) as Prefs
  await lazy.preloadEnabledModules({} as Prefs,false);await lazy.preloadEnabledModules(prefs({}),false)
  expect(called()).toEqual([])
  await lazy.preloadEnabledModules(prefs({delivery:true,jarvis:true}),false)
  expect(called()).toEqual([lazy.DeliveryBar,lazy.JarvisButton,lazy.JarvisBar,lazy.JarvisSettings])
  await lazy.preloadEnabledModules(prefs({githubBridge:true,design:true,apexChats:true,testWallet:true}),false)
  expect(called()).toEqual([lazy.GitHubBridgeButton,lazy.DesignButton,lazy.DesignPalette,lazy.ApexChatsButton])
  await lazy.preloadEnabledModules(prefs({}),true)
  expect(called()).toEqual([lazy.DesignPage])
  spies[0].mockRejectedValueOnce(Error('chunk missing'))
  await expect(lazy.preloadEnabledModules(prefs({delivery:true}),false)).resolves.toBeDefined()
})
