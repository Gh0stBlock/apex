import {mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {describe,expect,it} from 'vitest'
import {Store} from '../src/main/store'
import {Projects} from '../src/main/projects'
import {buildProjectContext,conversationMemory,promptWithProjectContext,visibleProjectPrompt} from '../src/shared/projects'
import {normalizeEntry} from '../src/shared/transcript'
import {codexItem} from '../src/shared/codex'
import {transcriptReferenceTexts} from '../src/shared/pullRequests'
import type {Item,SessionSummary} from '../src/shared/types'

function setup() {
  const dir=mkdtempSync(join(tmpdir(),'apex-projects-')),store=new Store(dir)
  const summary=(id:string)=>store.session(id).deleted?undefined:{id,title:store.session(id).title ?? id} as SessionSummary
  const projects=new Projects(store,()=>{},summary)
  const project=projects.create({name:'Garden',context:'Focus on the trial.',cwd:dir})
  return {dir,store,projects,project}
}
const items=(answer='Trial lasts 14 days.'):Item[]=>[
  {id:'u1',kind:'user',text:'How long does the trial last?'},
  {id:'secret',kind:'thinking',text:'HIDDEN REASONING'},
  {id:'tool',kind:'tool',name:'Read',input:'PRIVATE INPUT',result:'PRIVATE TOOL RESULT',done:true},
  {id:'progress',kind:'text',phase:'progress',text:'Checking...'},
  {id:'a1',kind:'text',phase:'final',text:answer}
]
describe('Shared project context',()=>{
  it('persists notes and visible completed exchanges across restarts, only sharing explicit members',()=>{
    const t=setup(),other=t.projects.create({name:'Unrelated',context:'OTHER PROJECT'})
    t.store.patchSession('research',{title:'Garden research'});t.projects.attach('research',t.project.id);t.projects.capture('research',items())
    t.store.patchSession('outside',{title:'Outside'});t.projects.attach('outside',other.id);t.projects.capture('outside',items('DO NOT SHARE'))
    t.store.patchSession('followup',{});t.projects.attach('followup',t.project.id)
    const text=t.projects.forConversation('followup')!
    expect(text).toContain('Trial lasts 14 days.');expect(text).toContain('Focus on the trial.')
    expect(text).not.toMatch(/DO NOT SHARE|HIDDEN REASONING|PRIVATE INPUT|PRIVATE TOOL RESULT|Checking/)
    expect(t.projects.context(t.project.id,'research').sources).toEqual([])
    t.store.flush()
    const restored=new Store(t.dir),service=new Projects(restored,()=>{},()=>({title:'Research'} as SessionSummary))
    expect(service.forConversation('followup')).toContain('Trial lasts 14 days.')
    t.projects.attach('research',null)
    expect(t.projects.forConversation('followup')).not.toContain('Trial lasts 14 days.')
    t.store.flush();restored.flush()
  })
  it('keeps membership, stops sharing deleted conversations and removes projects without deleting threads',()=>{
    const t=setup()
    t.store.patchSession('thread',{title:'Keep me'});t.projects.attach('thread',t.project.id);t.projects.capture('thread',items())
    t.store.patchSession('thread',{deleted:true})
    expect(t.projects.context(t.project.id).sources).toEqual([])
    t.projects.remove(t.project.id)
    expect(t.store.session('thread').title).toBe('Keep me')
    expect(t.store.session('thread').projectId).toBeUndefined()
    expect(t.projects.list()).toEqual([]);t.store.flush()
  })
  it('does not publish in-flight, failed, deliberately interrupted or moved captures',()=>{
    const t=setup()
    t.store.patchSession('thread',{});t.projects.attach('thread',t.project.id)
    const push=()=>t.projects.observe({type:'session',sessionId:'thread',event:{type:'items',patches:items()}})
    push();expect(t.projects.context(t.project.id).sources).toEqual([])
    t.projects.observe({type:'session',sessionId:'thread',event:{type:'turn-done',isError:true}})
    expect(t.projects.context(t.project.id).sources).toEqual([])
    push();t.projects.interrupted('thread')
    t.projects.observe({type:'session',sessionId:'thread',event:{type:'turn-done',isError:false}})
    expect(t.projects.context(t.project.id).sources).toEqual([])
    push();t.projects.attach('thread',null)
    t.projects.observe({type:'session',sessionId:'thread',event:{type:'turn-done',isError:false}})
    expect(t.projects.context(t.project.id).sources).toEqual([])
    t.projects.attach('thread',t.project.id);push()
    t.projects.observe({type:'session',sessionId:'thread',event:{type:'turn-done',isError:false}})
    expect(t.projects.context(t.project.id).sources).toHaveLength(1);t.store.flush()
  })
  it('rejects stale edits and invalid folders before replacing shared notes',()=>{
    const t=setup()
    t.projects.update(t.project.id,{name:'Garden trial',context:'New decision'},1)
    expect(()=>t.projects.update(t.project.id,{name:'Lost edit',context:'Old'},1)).toThrow('autre fenêtre')
    expect(()=>t.projects.update(t.project.id,{name:'Broken',context:'',cwd:'relative'},2)).toThrow('existant')
    expect(t.projects.get(t.project.id).context).toBe('New decision');t.store.flush()
  })
  it('bounds memory and prompt context while retaining several peer sources',()=>{
    const t=setup()
    let memory=conversationMemory(items('x'.repeat(100000)),'Research')!
    for(let i=2;i<10;i++)memory=conversationMemory(items('y'.repeat(5000)).map(item=>({...item,id:item.id+i})),'Research',memory)!
    expect(memory.turns).toHaveLength(3);expect(memory.turns.every(turn=>turn.answer.length<=4500)).toBe(true)
    const context=buildProjectContext({...t.project,context:'n'.repeat(16000)},Array.from({length:20},(_,i)=>({id:`peer-${i}`,memory})))
    expect(context.text.length).toBeLessThanOrEqual(40000);expect(context.sources).toHaveLength(8);t.store.flush()
  })
  it('refreshes context per message without polluting native history, titles or reference discovery',()=>{
    const original='Continue the Garden trial.',wire=promptWithProjectContext(original,'PEER ONLY https://github.com/o/r/pull/1','Prior engine context')
    expect(wire).toContain('PEER ONLY');expect(wire).toContain('Prior engine context');expect(visibleProjectPrompt(wire)).toBe(original)
    expect(normalizeEntry({type:'user',uuid:'u',message:{content:wire}})[0]).toMatchObject({kind:'user',text:original})
    expect(codexItem({type:'userMessage',id:'u',content:[{type:'text',text:wire}]})[0].text).toBe(original)
    expect(transcriptReferenceTexts({type:'user',message:{content:wire}})).toEqual([original])
    expect(visibleProjectPrompt('APEX_SHARED_PROJECT_CONTEXT_V1\nnot-json\nAPEX_CURRENT_USER_MESSAGE\nHello')).toContain('not-json')
    expect(promptWithProjectContext('normal',undefined)).toBe('normal')
  })
})

describe('Project order',()=>{
  it('moves a project before or after another, saves the order and refuses unknown projects',()=>{
    const t=setup(),b=t.projects.create({name:'B',context:''}),c=t.projects.create({name:'C',context:''})
    const names=()=>t.projects.list().map(project=>project.name)
    t.projects.move(c.id,t.project.id,'before');expect(names()).toEqual(['C','Garden','B'])
    t.projects.move(c.id,b.id,'after');expect(names()).toEqual(['Garden','B','C'])
    t.projects.move(b.id,b.id,'after');expect(names()).toEqual(['Garden','B','C'])
    expect(()=>t.projects.move('missing',b.id,'before')).toThrow()
    expect(()=>t.projects.move(b.id,c.id,'inside' as 'before')).toThrow()
    t.store.flush()
    expect(new Projects(new Store(t.dir),()=>{},()=>undefined).list().map(project=>project.name)).toEqual(['Garden','B','C'])
  })
})
