import {homedir} from 'node:os'
import {join} from 'node:path'
import {expect,it} from 'vitest'
import {GroupStatus} from '../src/main/groupStatus'
import {conversationActivity} from '../src/shared/activity'
import {memberState} from '../src/shared/groupStatus'
import type {SessionSummary} from '../src/shared/types'

// Read-only: Git optional locks/hooks/fsmonitor disabled, one GraphQL read; no fetch, checkout, SHIP launch or model.
// APEX_GROUP_STATUS_WORKTREES: colon-separated worktree paths, each standing for one grouped conversation.
it.skipIf(!process.env.APEX_GROUP_STATUS_WORKTREES)('reads real worktrees, PRs and SHIP run folders for a group',async()=>{
  const paths=process.env.APEX_GROUP_STATUS_WORKTREES!.split(':').filter(Boolean)
  const members=paths.map((cwd,index):SessionSummary=>({id:`m${index}`,title:cwd.split('/').at(-1)!,cwd,accountId:null,pinned:false,archived:false,lastActivityAt:index,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false}))
  const service=new GroupStatus({members:id=>id==='live'?members:undefined,shipRoot:join(homedir(),'Library','Application Support','Apex','runs'),shipRequested:()=>true})
  const snapshot=await service.get('live')
  expect(snapshot.members).toHaveLength(paths.length)
  expect(snapshot.warnings).toEqual([])
  const rows=snapshot.members.map((evidence,index)=>{
    const state=memberState(conversationActivity(members[index]),evidence,{started:true})
    return {cwd:members[index].title,branch:evidence.branch,pr:evidence.pr && {number:evidence.pr.number,state:evidence.pr.state,base:evidence.pr.base,checks:evidence.pr.checks,localDiffers:evidence.pr.localDiffers},ship:evidence.ship && {round:evidence.ship.round,verdict:evidence.ship.verdict,grade:evidence.ship.grade,final:evidence.ship.final,running:evidence.ship.running,interrupted:evidence.ship.interrupted,legacy:evidence.ship.legacy,blocking:evidence.ship.blocking,stopped:evidence.ship.stopped,captures:evidence.ship.captures},label:state.label[1],needsYou:state.needsYou}
  })
  const toast=rows.find(row=>row.branch==='fix/toast-latency')
  if(toast){expect(toast.pr?.state).toBe('merged');expect(toast.label).toMatch(/^Merged into/);expect(toast.ship?.captures?.count).toBeGreaterThan(0)}
  for(const row of rows)if(row.branch)expect(row.branch).not.toMatch(/^(dev|staging|main)$/)
  // feature/i18n has 17 round files from the earlier protocol and no report: never an alarm.
  const i18n=rows.find(row=>row.branch==='feature/i18n')
  if(i18n?.ship){expect(i18n.ship.legacy).toBe(true);expect(i18n.ship.interrupted).toBe(false)}
  console.log(JSON.stringify({readOnly:true,rows},null,1))
},120000)
