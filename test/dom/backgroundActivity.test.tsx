// @vitest-environment jsdom
import {act} from 'react'
import {expect,it,vi} from 'vitest'
import {useDomHost} from './helpers'
import {BackgroundActivity} from '../../src/renderer/src/components/BackgroundActivity'

vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr})}))
vi.mock('../../src/renderer/src/components/LocalStopButton',()=>({LocalStopButton:()=><button>Stop</button>}))
const dom=useDomHost()
const show=(state:any)=>act(async()=>dom.root.render(<BackgroundActivity sessionId="s" canStop state={state}/>))

it('names a single task directly, with no list to open',async()=>{
  await show({count:1,tasks:[{id:'one',label:'Build the pricing page'}]})
  expect(dom.host.querySelector('strong')!.textContent).toBe('Build the pricing page')
  expect(dom.host.textContent).toContain('You can keep writing');expect(dom.host.querySelector('details')).toBeNull()
  expect(dom.host.querySelector('button')).not.toBeNull()
})
it('counts several tasks and lists them, and keeps an interrupted follow-up explicit',async()=>{
  await show({count:2,tasks:[{id:'one',label:'Build the page'},{id:'two',label:'Read the logs'}]})
  expect(dom.host.querySelector('strong')!.textContent).toBe('2 background task(s)');expect(dom.host.querySelectorAll('li')).toHaveLength(2)
  await show({count:1,unconfirmed:true,tasks:[{id:'one',label:'Build the page'}]})
  expect(dom.host.querySelector('strong')!.textContent).toBe('1 task(s), tracking interrupted');expect(dom.host.textContent).toContain('Completion is unconfirmed')
  await show(undefined);expect(dom.host.childElementCount).toBe(0)
})
