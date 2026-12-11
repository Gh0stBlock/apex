// @vitest-environment jsdom
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {expect,it,vi} from 'vitest'
import {Process} from '../../src/renderer/src/components/Process'
import type {Item} from '../../src/shared/types'

const mocks=vi.hoisted(()=>({render:vi.fn()}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>{mocks.render();return {language:'en',t:(fr:string,en?:string)=>en ?? fr}}}))
vi.mock('../../src/renderer/src/components/AgentActivity',()=>({AgentActivity:()=>null}))
vi.mock('../../src/renderer/src/components/ResponseModelBadges',()=>({ResponseModelBadges:()=>null}))

it('does not recalculate an unchanged older process when the conversation rerenders',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const host=document.createElement('div');document.body.append(host)
  const root=createRoot(host),items:Item[]=[],onInspect=()=>{}
  try {
    mocks.render.mockClear()
    await act(async()=>root.render(<div><Process items={items} active={false} onInspect={onInspect}/><span>first</span></div>))
    expect(mocks.render).toHaveBeenCalledTimes(1)
    await act(async()=>root.render(<div><Process items={items} active={false} onInspect={onInspect}/><span>stream update</span></div>))
    expect(mocks.render).toHaveBeenCalledTimes(1)
    await act(async()=>root.render(<div><Process items={items} active onInspect={onInspect}/><span>changed</span></div>))
    expect(mocks.render).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain('Working')
  } finally {
    await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals()
  }
})
