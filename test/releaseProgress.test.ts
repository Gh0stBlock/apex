import {describe,expect,it} from 'vitest'
import {conversationActivity} from '../src/shared/activity'
import {conversationTurns} from '../src/shared/process'
import {releaseProgress,updaterProgress} from '../src/shared/releaseProgress'
import type {Item,SessionSummary} from '../src/shared/types'

const activity=(status:SessionSummary['status']='running')=>conversationActivity({status} as SessionSummary)
const plan:Item={kind:'plan',id:'p',steps:[{label:'Checks',status:'completed'},{label:'Build',status:'in_progress'},{label:'Publish',status:'pending'},{label:'Verify production',status:'pending'}]}
const turn=(prompt:string,items:Item[]=[plan])=>conversationTurns([{kind:'user',id:'u',text:prompt},...items],true)[0]

describe('Release footer progress',()=>{
  it('follows Codex plans and Claude todos for a requested upgrade or deployment',()=>{
    expect(releaseProgress(turn('Déployer la nouvelle version'),activity())).toMatchObject({kind:'deployment',source:'plan',state:'running',completed:1,total:4,current:'Build'})
    const todos:Item={kind:'tool',id:'t',name:'TodoWrite',done:true,input:{todos:[{content:'Tests',status:'completed'},{content:'Package',status:'in_progress'}]}}
    expect(releaseProgress(turn('Update l’app',[todos]),activity())).toMatchObject({kind:'upgrade',completed:1,total:2,current:'Package'})
  })
  it('requires release context and never derives a time percentage from prose or tools',()=>{
    expect(releaseProgress(turn('Refactor the parser'),activity())).toBeUndefined()
    const prose:Item={kind:'text',id:'msg',text:'90% done, almost live'}
    expect(releaseProgress(turn('Mets en prod',[prose]),activity())).toMatchObject({completed:0,total:0,steps:[]})
    expect(releaseProgress(turn('Why did the deployment take so long?',[prose]),activity('idle'))).toBeUndefined()
  })
  it('detects actual packaging/deployment commands when the request is just a short continuation',()=>{
    const command=(command:string):Item=>({kind:'tool',id:'cmd',name:'Bash',input:{command},done:false})
    expect(releaseProgress(turn('Continue',[plan,command('npm run prepare:update')]),activity())?.kind).toBe('upgrade')
    expect(releaseProgress(turn('Continue',[plan,command('vercel deploy --prod')]),activity())?.kind).toBe('deployment')
  })
  it('shows waiting, error and paused states without completing unfinished steps',()=>{
    const current=turn('Mise en production')
    expect(releaseProgress(current,activity('waiting'))).toMatchObject({state:'waiting',completed:1,total:4})
    expect(releaseProgress(current,activity('error'))).toMatchObject({state:'error',completed:1,total:4})
    expect(releaseProgress(current,activity('idle'))).toMatchObject({state:'paused',completed:1,total:4})
  })
  it('never carries a previous plan into a new turn or a queued message',()=>{
    const turns=conversationTurns([{kind:'user',id:'one',text:'Mise en prod'},plan,{kind:'user',id:'two',text:'Explain a chart'},{kind:'user',id:'queued',text:'Upgrade Apex',delivery:'queued'}],true)
    expect(releaseProgress(turns[1],activity())).toBeUndefined();expect(releaseProgress(turns[2],activity())).toBeUndefined()
    const complete={...plan,steps:plan.steps.map(step=>({...step,status:'completed' as const}))}
    expect(releaseProgress(turn('Deploy',[complete]),activity('idle'))).toMatchObject({state:'completed',completed:4,total:4,source:'plan'})
  })
  it('uses native Update phases for verification progress and leaves restart unfinished',()=>{
    const updates={currentVersion:'0.5.19',availableVersion:'0.5.20',notes:[],canInstall:true,installing:true,phase:'signature' as const}
    expect(updaterProgress(updates,'en')).toMatchObject({source:'updater',completed:3,total:5,current:'Signature and version'})
    expect(updaterProgress({...updates,phase:'restart'},'fr')).toMatchObject({completed:4,total:5,state:'running',current:'Redémarrage'})
    expect(updaterProgress({...updates,installing:false,error:'Bad signature'},'en')).toMatchObject({state:'error',completed:3,error:'Bad signature'})
    expect(updaterProgress({...updates,installing:false,phase:undefined},'fr')).toBeUndefined()
  })
})
