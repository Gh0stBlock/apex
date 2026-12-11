import type {Item} from './types'

export interface PlanStep {label:string;status:'pending' | 'in_progress' | 'completed'}
export interface WorkProgress {steps:PlanStep[];completed:number;total:number;current?:string;source:'plan' | 'tasks'}
const state=(value:unknown):PlanStep['status'] | undefined=>value==='inProgress'?'in_progress':value==='pending' || value==='in_progress' || value==='completed'?value:undefined

/** Native structured lists only. No estimates from prose, tokens or the number of tool calls. */
export function planSteps(value:unknown):PlanStep[] | undefined {
  if(!Array.isArray(value) || value.length>=200) return undefined
  const steps:PlanStep[]=[]
  for(const entry of value) {
    if(!entry || typeof entry!=='object') return undefined
    if(entry.status==='cancelled' || entry.status==='deleted') continue
    const status=state(entry.status),label=entry.label ?? entry.step ?? entry.content ?? entry.subject
    if(!status || typeof label!=='string' || !label.trim()) return undefined
    steps.push({label:label.trim().slice(0,300),status})
  }
  return steps
}
const json=(value:unknown):any=>{if(typeof value!=='string')return value;try{return JSON.parse(value)}catch{return undefined}}
const taskId=(value:unknown):string | undefined=>(typeof value==='string' || typeof value==='number') && /^[a-zA-Z0-9_-]{1,128}$/.test(String(value))?String(value):undefined
function summarize(steps:PlanStep[] | undefined,source:WorkProgress['source']):WorkProgress | undefined {
  return steps?.length?{steps,completed:steps.filter(step=>step.status==='completed').length,total:steps.length,current:steps.find(step=>step.status==='in_progress')?.label,source}:undefined
}
export function workProgress(items:Item[]):WorkProgress | undefined {
  const native=items.findLast((item):item is Extract<Item,{kind:'plan'}>=>item.kind==='plan')
  if(native) return summarize(planSteps(native.steps),'plan')
  let steps:PlanStep[] | undefined,source:WorkProgress['source']='plan'
  const tasks=new Map<string,PlanStep>()
  for(const item of items) {
    if(item.kind!=='tool' || !item.done || item.isError) continue
    const input=(item.input ?? {}) as Record<string,any>
    if(item.name==='TodoWrite' || item.name==='update_plan') {
      const parsed=planSteps(item.name==='TodoWrite'?input.todos:input.plan)
      if(parsed) {steps=parsed;source='plan'}
    } else if(item.name==='TaskCreate') {
      const result=json(item.result)
      const id=taskId(result?.task?.id ?? result?.id ?? (typeof item.result==='string'?/^Task #([\w-]+) created successfully\b/.exec(item.result)?.[1]:undefined))
      if(id && typeof input.subject==='string' && input.subject.trim()) {
        tasks.set(id,{label:input.subject.slice(0,300),status:'pending'});steps=[...tasks.values()];source='tasks'
      }
    } else if(item.name==='TaskUpdate') {
      const id=taskId(input.taskId),status=state(input.status)
      if(!id) continue
      if(input.status==='deleted') tasks.delete(id)
      else if(status) tasks.set(id,{label:typeof input.subject==='string'?input.subject.slice(0,300):tasks.get(id)?.label ?? `Task #${id}`,status})
      else continue
      steps=[...tasks.values()];source='tasks'
    } else if(item.name==='TaskList') {
      const result=json(item.result),list=Array.isArray(result)?result:result?.tasks
      const parsed=planSteps(list)
      if(parsed && Array.isArray(list) && list.every(entry=>taskId(entry.id))) {
        tasks.clear()
        for(const entry of list) {
          const parsed=planSteps([entry])!
          if(parsed.length) tasks.set(String(entry.id),parsed[0])
        }
        steps=[...tasks.values()];source='tasks'
      }
    }
  }
  return summarize(steps,source)
}
