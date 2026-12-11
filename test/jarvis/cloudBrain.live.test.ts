// Explicit opt-in only: synthetic titles and utterances, no Apex session and no message delivery.
import {describe,expect,it} from 'vitest'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {askVoiceClaude} from '../../src/main/jarvis/cloudBrain'
import type {Account} from '../../src/shared/types'

const account:Account={id:'synthetic',label:'Claude',letter:'C',color:'#000',kind:'cli',configDir:null,loggedIn:true}
const candidates=[{id:'alpha',title:'Onboarding flow',folder:'Product'},{id:'beta',title:'Stripe checkout',folder:'Engineering'},{id:'gamma',title:'Weekly planning',folder:'Operations'}]
const cases=[
  {text:'Retrouve la discussion sur le paiement Stripe',shownId:'gamma',expected:'open',id:'beta'},
  {text:'Dans onboarding, dis-lui de relancer les tests',shownId:'beta',expected:'send',id:'alpha'},
  {text:'Reviens sur le planning de la semaine',shownId:'alpha',expected:'open',id:'gamma'},
  {text:'Dans cette conversation, dis bonjour',shownId:'beta',expected:'send',id:'beta'}
]

describe.skipIf(process.env.APEX_TEST_CLAUDE_VOICE!=='1')('Claude voice understanding with synthetic data',()=>{
  it.each(cases)('$text',async sample=>{
    const start=Date.now()
    const result=await askVoiceClaude(join(homedir(),'.local/bin/claude'),account,{text:sample.text,shownId:sample.shownId,announcedId:null,lastId:null,candidates},raw=>console.log(JSON.stringify({raw})))
    console.log(JSON.stringify({text:sample.text,elapsedMs:Date.now()-start,result}))
    expect(result).toMatchObject({kind:sample.expected,id:sample.id})
  },25_000)
})
