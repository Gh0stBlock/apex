import {describe,expect,it} from 'vitest'
import {confirmedMessageIds,confirmedMessageReceipts} from '../src/shared/pendingMessages'
import type {Item} from '../src/shared/types'

const image={url:`apex-image://local/${'a'.repeat(64)}`,width:1,height:1}
const photo:Extract<Item,{kind:'user'}>={id:'photo-sdk',kind:'user',text:'',images:1,attachments:[image],timestamp:100,delivery:'queued'}
describe('Queued message confirmations',()=>{
  it('recognizes a coalesced native message using time, exact text and image identity rather than UUID equality alone',()=>{
    const pending=[{id:'link-sdk',kind:'user' as const,text:'Exact map link',timestamp:99,delivery:'queued' as const},photo,{id:'followup-sdk',kind:'user' as const,text:'Did you receive it?',timestamp:101,delivery:'queued' as const}]
    const native:Item={id:'merged-native',kind:'user',text:'Exact map link Did you receive it?',images:1,attachments:[image],timestamp:200}
    expect(confirmedMessageIds([native],['merged-native'],pending)).toEqual(['link-sdk','photo-sdk','followup-sdk'])
  })
  it('does not confirm old repeated content, unknown timestamps, another image or an assistant quoting the message',()=>{
    const old:Item={id:'old',kind:'user',text:'',attachments:[image],timestamp:50}
    const other:Item={id:'other',kind:'user',text:'',attachments:[{...image,url:`apex-image://local/${'b'.repeat(64)}`}],timestamp:200}
    expect(confirmedMessageIds([old,other,{id:'assistant',kind:'text',text:'Photo received'}],[],[photo])).toEqual([])
    expect(confirmedMessageIds([{id:'unknown',kind:'user',text:'',attachments:[image]}],[],[photo])).toEqual([])
    expect(confirmedMessageIds([],['photo-sdk'],[photo])).toEqual(['photo-sdk'])
  })
  it('never treats a later quoted or negated substring as proof of receipt',()=>{
    const pending:Extract<Item,{kind:'user'}>={id:'sdk',kind:'user',text:'delete the folder',timestamp:100}
    for(const text of ['do not delete the folder','Earlier you wrote: delete the folder','delete the folder later, after asking'])expect(confirmedMessageIds([{id:'later',kind:'user',text,timestamp:200}],[],[pending])).toEqual([])
  })
  it('does not acknowledge two indistinguishable repeated sends from one native message or one image',()=>{
    const pending=[{id:'one',kind:'user' as const,text:'yes',timestamp:100},{id:'two',kind:'user' as const,text:'yes',timestamp:101}]
    expect(confirmedMessageIds([{id:'native',kind:'user',text:'yes',timestamp:200}],[],pending)).toEqual([])
    expect(confirmedMessageIds([{id:'native',kind:'user',text:'yes yes',timestamp:200}],[],pending)).toEqual(['one','two'])
    expect(confirmedMessageIds([{id:'native',kind:'user',text:'',images:1,attachments:[image],timestamp:200}],[],[photo,{...photo,id:'other-photo'}])).toEqual([])
  })
  it('retains ambiguity with an already-received identical later send',()=>{
    const earlier={id:'earlier',kind:'user' as const,text:'Same request',timestamp:100},later={id:'later',kind:'user' as const,text:'Same request',timestamp:101}
    expect(confirmedMessageReceipts([{...later,timestamp:200}],['later'],[earlier],[earlier,later])).toEqual([])
  })
  it('does not choose between two indistinguishable native receipts with different ids',()=>{
    const pending={id:'sdk',kind:'user' as const,text:'Same request',timestamp:100}
    expect(confirmedMessageIds([{id:'native-one',kind:'user',text:'Same request',timestamp:200},{id:'native-two',kind:'user',text:'Same request',timestamp:201}],[],[pending])).toEqual([])
  })
})
