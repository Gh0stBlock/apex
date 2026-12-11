import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {expect,it} from 'vitest'
import {normalizeEntry,applyPatches,buildIndex} from '../src/shared/transcript'
import type {Item} from '../src/shared/types'

it.skipIf(process.env.APEX_BUILD_TIMELINE_FIXTURE!=='1')('builds a non-personal renderer fixture from the actual native normalizer',()=>{
  const raw=[
    {type:'user',uuid:'before',timestamp:'2026-10-29T00:00:00Z',message:{content:'Première demande'}},
    {type:'assistant',uuid:'first-answer',message:{id:'m-first',model:'claude-opus-5-5',content:[{type:'text',text:'Réponse du premier tour.'}],stop_reason:'end_turn',usage:{input_tokens:1,output_tokens:2}}},
    {type:'user',uuid:'command',timestamp:'2026-10-29T00:01:00Z',message:{content:'<command-message>ship</command-message>\n<command-name>/ship</command-name>\n<command-args>puis merge</command-args>'}},
    {type:'user',uuid:'skill-private',isMeta:true,message:{content:'Base directory for this skill: /fixture/ship\nHidden fixture instructions'}},
    {type:'assistant',uuid:'merge-answer',message:{id:'m-merge',model:'claude-opus-5-5',content:[{type:'text',text:'La PR #384 est mergée dans dev.'}],stop_reason:'end_turn',usage:{input_tokens:3,output_tokens:4}}},
    {type:'user',uuid:'question',timestamp:'2026-10-29T00:02:00Z',message:{content:'?'}},
    {type:'assistant',uuid:'question-answer',message:{id:'m-question',model:'claude-opus-5-5',content:[{type:'text',text:'Le changement est déjà mergé.'}],stop_reason:'end_turn',usage:{input_tokens:5,output_tokens:6}}}
  ],items:Item[]=[],index=buildIndex(items)
  for(const entry of raw)applyPatches(items,index,normalizeEntry(entry))
  expect(items.find(item=>item.id==='command')).toMatchObject({kind:'user',text:'/ship puis merge'})
  const pending:Item={id:'pending',kind:'user',text:'Vérification du reçu uniquement',timestamp:Date.parse('2026-10-29T00:03:00Z'),delivery:'unconfirmed'}
  const version=JSON.parse(readFileSync(resolve('package.json'),'utf8')).version,directory=resolve(`audit/2026-10-16/logic-${version}`)
  mkdirSync(directory,{recursive:true})
  writeFileSync(resolve(directory,'timeline-fixture.json'),JSON.stringify({items:[...items,pending],stale:items.slice(0,3),received:[...items,{...pending,delivery:'sent'}]}))
})
