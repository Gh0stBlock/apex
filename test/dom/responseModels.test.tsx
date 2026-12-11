// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {expect,it,vi} from 'vitest'
import {Process} from '../../src/renderer/src/components/Process'
import {conversationTurns} from '../../src/shared/process'
import {tokenWithModel,zeroTokens} from '../../src/shared/tokenUsage'

vi.mock('../../src/renderer/src/store',()=>({api:{},toast:vi.fn(),getState:()=>({prefs:{language:'en'}})}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr}),translate:(text:string)=>text}))
const dom = useDomHost()

it('keeps an older response’s model badge when the selected simulation/current model changes',async()=>{
  const turn=conversationTurns([{kind:'user',id:'u',text:'Request'},{kind:'text',id:'a',text:'Answer',phase:'final',model:'claude-fable-5-1'}],false)[0]
  const render=(current:string)=>act(async()=>dom.root.render(<Process items={turn.process} active={false} models={turn.models} hasResponse simulationModel={current}/>))
  await render('claude-opus-5-5')
  expect(dom.host.textContent).toContain('Claude · Fable 5.1')
  await render('gpt-6.1-sol')
  expect(dom.host.querySelector('[data-model]')?.getAttribute('data-model')).toBe('claude-fable-5-1');expect(dom.host.textContent).not.toContain('GPT')
})
it('shows the model in the collapsed process header while a response is streaming',async()=>{
  const usage=tokenWithModel(zeroTokens(),'claude-opus-5-5')
  await act(async()=>dom.root.render(<Process items={[{kind:'usage',id:'m',usage}]} usage={usage} active thinking/>))
  expect(dom.host.querySelector('.process-head')?.textContent).toContain('Claude · Opus 5.5')
  expect(dom.host.querySelector('.process-body')).toBeNull()
})
it('marks unknown history rather than borrowing the current model',async()=>{
  await act(async()=>dom.root.render(<Process items={[]} active={false} hasResponse simulationModel="claude-opus-5-5"/>))
  expect(dom.host.textContent).toContain('Model not recorded');expect(dom.host.textContent).not.toContain('Opus')
})
it('labels aggregate model evidence as turn accounting, including subagents',async()=>{
  await act(async()=>dom.root.render(<Process items={[]} active={false} hasResponse models={{models:['claude-haiku-4-5','gpt-6.1-sol'],scope:'turn'}}/>))
  expect(dom.host.textContent).toContain('Turn · Claude · Haiku 4.5');expect(dom.host.textContent).toContain('OpenAI · GPT 6.1 Sol')
  expect(dom.host.querySelector('.response-model-badges')?.getAttribute('title')).toContain('including subagents')
})

it('shows live Google activity, the confirmed turn model and the latest public update without opening Process',async()=>{
  const turn=conversationTurns([{kind:'user',id:'u',provider:'antigravity',engineModel:'gemini-4-carbon',text:'Review'}],true)[0]
  const render=(props:Partial<Parameters<typeof Process>[0]>)=>act(async()=>dom.root.render(<Process items={[]} active provider="antigravity" models={turn.models} {...props}/>))
  await render({thinking:true})
  expect(dom.host.textContent).toContain('Gemini is thinking');expect(dom.host.textContent).not.toMatch(/Model pending|Step total unknown/)
  expect(dom.host.querySelector('[data-model]')?.getAttribute('data-model')).toBe('gemini-4-carbon')
  expect(dom.host.querySelector('[role=progressbar]')).toBeNull()
  const file={id:'file',kind:'tool' as const,name:'File',toolKind:'read',input:{Path:'/project/SPEC.md'},done:false}
  await render({items:[file,{...file,id:'second',name:'Other',done:true}]})
  expect(dom.host.querySelector('.process-state')?.textContent).toContain('SPEC.md')
  await render({items:[{...file,done:true}],draft:'First update\n\nThe integration tests have started.'})
  expect(dom.host.textContent).toContain('Completed');expect(dom.host.textContent).toContain('The integration tests have started.')
  await render({waiting:true,items:[file]})
  expect(dom.host.querySelector('.process-state')?.textContent).toBe('Waiting for your response')
  await render({items:[{id:'plan',kind:'plan',steps:[{label:'Run checks',status:'in_progress'}]}]})
  expect(dom.host.textContent).toContain('Run checks');expect(dom.host.querySelector('[role=progressbar]')?.getAttribute('aria-valuemax')).toBe('1')
})
