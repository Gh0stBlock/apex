// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {expect,it,vi} from 'vitest'
import {ReleaseProgress} from '../../src/renderer/src/components/ReleaseProgress'
import {conversationActivity} from '../../src/shared/activity'
import {conversationTurns} from '../../src/shared/process'
import type {SessionSummary} from '../../src/shared/types'
import type {UpdateView} from '../../src/shared/updates'

vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr})}))
const turn=conversationTurns([{kind:'user',id:'u',text:'Déployer en production'},{kind:'plan',id:'p',steps:[{label:'Checks',status:'completed'},{label:'Build',status:'in_progress'},{label:'Deploy',status:'pending'}]}],true)[0]
const activity=(status:SessionSummary['status']='running')=>conversationActivity({status} as SessionSummary)
const dom = useDomHost()

it('shows step counts, the current step and keyboard-accessible details',async()=>{
  await act(async()=>dom.root.render(<ReleaseProgress turn={turn} activity={activity()}/>))
  const bar=dom.host.querySelector('[role=progressbar]')!,toggle=dom.host.querySelector<HTMLButtonElement>('button')!
  expect(dom.host.textContent).toContain('1/3 steps');expect(dom.host.textContent).toContain('Build')
  expect(bar.getAttribute('aria-valuenow')).toBe('1');expect(bar.getAttribute('aria-valuemax')).toBe('3')
  const fillWidth=dom.host.querySelector<HTMLElement>('.release-progress-fill')!.style.width
  expect(fillWidth.endsWith('%')).toBe(true);expect(parseFloat(fillWidth)).toBeCloseTo(100/3,4)
  await act(async()=>toggle.click())
  expect(toggle.getAttribute('aria-expanded')).toBe('true');expect(dom.host.querySelector('ol')!.id).toBe(toggle.getAttribute('aria-controls'))
  expect(dom.host.querySelectorAll('li')).toHaveLength(3);expect(dom.host.querySelector('[aria-current=step]')?.textContent).toContain('Build')
})
it('retains the count and exposes the wait rather than advancing while blocked',async()=>{
  await act(async()=>dom.root.render(<ReleaseProgress turn={turn} activity={activity('waiting')}/>))
  expect(dom.host.textContent).toContain('Waiting for you');expect(dom.host.querySelector('section')?.getAttribute('data-state')).toBe('waiting')
  expect(dom.host.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe('1')
})
it('lets the actual global updater take priority and exposes a failed verification phase',async()=>{
  const updates:UpdateView={currentVersion:'0.5.19',availableVersion:'0.5.20',canInstall:true,installing:true,notes:[],phase:'checksum'}
  await act(async()=>dom.root.render(<ReleaseProgress turn={turn} activity={activity()} updates={updates}/>))
  expect(dom.host.textContent).toContain('Upgrade 0.5.20');expect(dom.host.textContent).toContain('Package checksum');expect(dom.host.querySelector('section')?.getAttribute('data-source')).toBe('updater')
  await act(async()=>dom.root.render(<ReleaseProgress turn={turn} activity={activity()} updates={{...updates,installing:false,error:'Package changed'}}/>))
  expect(dom.host.querySelector('[role=alert]')?.textContent).toBe('Package changed');expect(dom.host.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe('2')
})
it('uses an indeterminate bar when steps are unknown and hides it for ordinary chat',async()=>{
  const unknown=conversationTurns([{kind:'user',id:'new',text:'Upgrade Apex'}],true)[0]
  await act(async()=>dom.root.render(<ReleaseProgress turn={unknown} activity={activity()}/>))
  expect(dom.host.textContent).toContain('Steps not reported');expect(dom.host.querySelector('[role=progressbar]')?.hasAttribute('aria-valuenow')).toBe(false)
  await act(async()=>dom.root.render(<ReleaseProgress activity={activity('idle')}/>))
  expect(dom.host.childElementCount).toBe(0)
})
it('labels a completed reported plan without claiming production is live',async()=>{
  const complete={...turn,process:[{kind:'plan' as const,id:'p',steps:[{label:'Deploy',status:'completed' as const}]}]}
  await act(async()=>dom.root.render(<ReleaseProgress turn={complete} activity={activity('idle')}/>))
  expect(dom.host.textContent).toContain('Plan completed');expect(dom.host.textContent).not.toContain('Production live')
  expect(dom.host.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe('1')
})
