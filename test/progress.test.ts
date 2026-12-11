import {describe,expect,it} from 'vitest'
import {workProgress,planSteps} from '../src/shared/progress'
import {conversationTurns} from '../src/shared/process'
import type {Item} from '../src/shared/types'

const tool=(id:string,name:string,input:unknown,result?:string,extra:Partial<Extract<Item,{kind:'tool'}>>={}):Item=>({id,kind:'tool',name,input,result,done:true,...extra})
const todos=(completed:number,total:number)=>Array.from({length:total},(_,index)=>({content:`Step ${index+1}`,status:index<completed?'completed':index===completed?'in_progress':'pending'}))
describe('Reported plan/task progress',()=>{
  it('does not turn tool-call totals, tokens or prose into a fabricated completion percentage',()=>{
    expect(workProgress([tool('read','Read',{}),tool('bash','Bash',{},'100% complete'),{kind:'text',id:'status',text:'Almost done, 90%'}])).toBeUndefined()
    expect(workProgress([])).toBeUndefined()
  })
  it('uses the latest accepted TodoWrite snapshot rather than adding snapshots together',()=>{
    const items=[tool('old','TodoWrite',{todos:todos(2,4)}),tool('new','TodoWrite',{todos:todos(3,7)})]
    expect(workProgress(items)).toMatchObject({completed:3,total:7,current:'Step 4',source:'plan'})
    items.push(tool('grow','TodoWrite',{todos:todos(3,9)}))
    expect(workProgress(items)).toMatchObject({completed:3,total:9})
  })
  it('ignores failed/unacknowledged updates and clears an explicitly empty plan',()=>{
    const valid=tool('good','TodoWrite',{todos:todos(1,3)})
    expect(workProgress([valid,tool('failed','TodoWrite',{todos:todos(3,3)},undefined,{isError:true}),tool('pending','TodoWrite',{todos:todos(3,3)},undefined,{done:false})])).toMatchObject({completed:1,total:3})
    expect(workProgress([valid,tool('clear','TodoWrite',{todos:[]})])).toBeUndefined()
  })
  it('tracks native Claude task ids, repeated updates and deletions without double-counting',()=>{
    const items=[tool('create1','TaskCreate',{subject:'Inspect'},'Task #1 created successfully: Inspect'),tool('create2','TaskCreate',{subject:'Check'},JSON.stringify({task:{id:'2'}})),tool('update1','TaskUpdate',{taskId:'1',status:'completed'}),tool('again','TaskUpdate',{taskId:'1',status:'completed'}),tool('update2','TaskUpdate',{taskId:'2',status:'in_progress'})]
    expect(workProgress(items)).toMatchObject({completed:1,total:2,current:'Check',source:'tasks'})
    items.push(tool('delete','TaskUpdate',{taskId:'2',status:'deleted'}))
    expect(workProgress(items)).toMatchObject({completed:1,total:1})
  })
  it('uses a structured TaskList as a replacement snapshot and reports unknown-id updates as tracked tasks',()=>{
    const items=[tool('update','TaskUpdate',{taskId:'old',status:'completed'}),tool('list','TaskList',{},JSON.stringify({tasks:[{id:'1',subject:'Build',status:'completed'},{id:'2',subject:'Verify',status:'in_progress'}]}))]
    expect(workProgress(items)).toMatchObject({completed:1,total:2,current:'Verify',source:'tasks'})
    expect(workProgress([tool('known-update','TaskUpdate',{taskId:'4',status:'in_progress'})])).toMatchObject({completed:0,total:1,current:'Task #4',source:'tasks'})
    expect(workProgress([tool('unrecognised-create','TaskCreate',{subject:'Unknown'},'No native task id')])).toBeUndefined()
  })
  it('normalizes native Codex plans and prefers their latest authoritative snapshot over old tool history',()=>{
    const steps=planSteps([{step:'Read',status:'completed'},{step:'Test',status:'inProgress'}])!
    expect(steps).toEqual([{label:'Read',status:'completed'},{label:'Test',status:'in_progress'}])
    const items:Item[]=[{kind:'plan',id:'native',steps},tool('old-call','update_plan',{plan:[{step:'Read',status:'completed'}]})]
    expect(workProgress(items)).toMatchObject({completed:1,total:2,current:'Test'})
    items.push({kind:'plan',id:'empty',steps:[]})
    expect(workProgress(items)).toBeUndefined()
  })
  it('keeps progress scoped to its conversation turn and does not force an active plan to 100%',()=>{
    const turns=conversationTurns([{kind:'user',id:'u1',text:'First'},tool('plan','TodoWrite',{todos:todos(1,3)}),{kind:'user',id:'u2',text:'Second'},tool('read','Read',{})],true)
    expect(workProgress(turns[0].process)).toMatchObject({completed:1,total:3})
    expect(workProgress(turns[1].process)).toBeUndefined()
    expect(turns[1].active).toBe(true)
  })
  it('rejects malformed/clipped plans and does not count cancelled steps as completed',()=>{
    for(const value of [null,{},[{content:'Missing status'}],[{step:'Unknown',status:'almost_done'}],todos(0,200)]) expect(planSteps(value)).toBeUndefined()
    expect(planSteps([{content:'Done',status:'completed'},{content:'Removed',status:'cancelled'}])).toEqual([{label:'Done',status:'completed'}])
  })
})
