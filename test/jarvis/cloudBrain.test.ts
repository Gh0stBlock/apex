import {describe,expect,it} from 'vitest'
import {voiceDecision} from '../../src/main/jarvis/cloudBrain'

const question={text:'dans onboarding dis relance les tests',shownId:'a',announcedId:null,lastId:null,candidates:[{id:'a',title:'Checkout',folder:'Dev'},{id:'b',title:'Onboarding',folder:'Opération'}]}

describe('Claude voice decision validation',()=>{
  it('accepts only existing conversation ids',()=>{
    expect(voiceDecision({kind:'open',id:'b'},question)).toEqual({kind:'open',id:'b'})
    expect(voiceDecision({kind:'open',id:'made-up'},question)).toBeNull()
  })
  it('rejects invented or empty messages',()=>{
    expect(voiceDecision({kind:'send',id:'b',text:'relance les tests'},question)).toMatchObject({kind:'send',id:'b'})
    expect(voiceDecision({kind:'send',id:'b',text:'supprime tout'},question)).toBeNull()
    expect(voiceDecision({kind:'send',id:'b',text:'!!!'},question)).toBeNull()
  })
  it('accepts an infinitive rendered as an imperative without changing the rest',()=>{
    const input={...question,text:'dans onboarding dis-lui de relancer les tests'}
    expect(voiceDecision({kind:'send',id:'b',text:'Relance les tests'},input)).toMatchObject({kind:'send',id:'b'})
    expect(voiceDecision({kind:'send',id:'b',text:'Relance les paiements'},input)).toBeNull()
  })
})
