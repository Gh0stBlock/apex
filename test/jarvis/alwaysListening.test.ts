import {describe,expect,it} from 'vitest'
import {planUtterance} from '../../src/shared/jarvis/plan'
import {context} from './fixtures'

describe('continuous Jarvis commands',()=>{
  it('sends an instruction to the currently displayed conversation',()=>{
    const plan=planUtterance('dans cette conversation dis ça',context({wake:false,followUp:false,alwaysListening:true}))
    expect(plan).toMatchObject({kind:'apply',target:{kind:'session',id:'checkout'},card:{target:{kind:'session',id:'checkout'},message:'Ça'}})
  })
  it('accepts a direct instruction without the wake word and retains the cancellation countdown',()=>{
    const plan=planUtterance('dis-lui de relancer les tests',context({wake:false,followUp:false,alwaysListening:true}))
    expect(plan).toMatchObject({kind:'apply',card:{target:{kind:'session',id:'checkout'},message:'Relancer les tests',countdown:3}})
  })
  it('sends spoken words to the named conversation, not the currently displayed one',()=>{
    const plan=planUtterance('dans la conversation onboarding dis bonjour',context({wake:false,followUp:false,alwaysListening:true}))
    expect(plan).toMatchObject({kind:'apply',target:{kind:'session',id:'onboarding'},card:{target:{kind:'session',id:'onboarding'},message:'Bonjour'}})
  })
  it('opens a new chat in the requested folder and keeps its topic as a draft',()=>{
    const plan=planUtterance('crée un nouveau chat sur onboarding et range-le dans Opération',context({wake:false,alwaysListening:true}))
    expect(plan).toMatchObject({kind:'nav',action:'newConversation',folderId:'operation',text:'Onboarding'})
  })
  it('uses the selected folder when a new chat folder name is ambiguous',()=>{
    const base=context({wake:false,alwaysListening:true})
    const folders=[{id:'first',label:'Operations A'},{id:'second',label:'Operations B'}]
    const text='crée un chat sur onboarding et range-le dans Operations'
    expect(planUtterance(text,{...base,folders})).toMatchObject({kind:'choice',choice:{slot:'folder'}})
    expect(planUtterance(text,{...base,folders,overrides:{folder:'second'}})).toMatchObject({kind:'nav',action:'newConversation',folderId:'second',text:'Onboarding'})
  })
  it('does not send unrelated speech as an instruction',()=>{
    expect(planUtterance('je vais faire un café',context({wake:false,followUp:false,alwaysListening:true}))).toEqual({kind:'ignore'})
  })
})
