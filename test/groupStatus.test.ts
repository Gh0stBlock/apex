import {mkdtempSync,mkdirSync,realpathSync,rmSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {conversationActivity} from '../src/shared/activity'
import {groupSummary,memberState,type GroupMemberEvidence,type MemberPullRequest,type ShipState} from '../src/shared/groupStatus'
import {GroupStatus,memberPullRequests,shipLedger,shipState} from '../src/main/groupStatus'
import type {DeliveryGit} from '../src/main/deliveryGit'
import type {SessionSummary} from '../src/shared/types'

const summary=(patch:Partial<SessionSummary>={}):SessionSummary=>({id:'worker',title:'Worker',cwd:'/work',accountId:null,pinned:false,archived:false,lastActivityAt:1,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false,...patch})
const activity=(patch:Partial<SessionSummary>={})=>conversationActivity(summary(patch))
const ship=(patch:Partial<ShipState>={}):ShipState=>({round:1,running:false,interrupted:false,legacy:false,blocking:false,final:false,stopped:false,commitsAfter:false,...patch})
const pr=(patch:Partial<MemberPullRequest>={}):MemberPullRequest=>({number:12,url:'https://github.com/team/app/pull/12',state:'open',base:'dev',checks:'SUCCESS',review:'',mergeState:'CLEAN',localDiffers:false,...patch})
const evidence=(patch:Partial<GroupMemberEvidence>={}):GroupMemberEvidence=>({id:'worker',branch:'feature/work',...patch})

describe('Grouped work states',()=>{
  it('reads the protocol path: working, SHIP, your review, merged into dev',()=>{
    expect(memberState(activity({status:'running'}),evidence())).toMatchObject({tone:'active',label:['Travail en cours','Working'],steps:{started:'done',work:'current'}})
    expect(memberState(activity({status:'running'}),evidence({ship:ship({running:true,round:2})}))).toMatchObject({label:['SHIP en cours','SHIP running'],steps:{work:'done',ship:'current'}})
    const ready=memberState(activity(),evidence({ship:ship({round:3,verdict:'vide',grade:'B'}),pr:pr()}))
    expect(ready).toMatchObject({tone:'ready',needsYou:true,label:['À valider par toi','Ready for your review'],steps:{ship:'done',validate:'current',dev:'pending'}})
    expect(ready.detail?.[0]).toContain('risque B')
    expect(memberState(activity(),evidence({ship:ship({verdict:'vide'}),pr:pr({state:'merged'})}))).toMatchObject({tone:'done',label:['Mergé sur dev','Merged into dev'],steps:{dev:'done',validate:'done'}})
    expect(memberState(activity(),evidence({pr:pr({state:'merged',base:'main'})})).label[0]).toBe('Mergée dans main')
  })
  it('puts blocked work first and marks the blocked step',()=>{
    const waiting=memberState(activity({status:'waiting'}),evidence({ship:ship({running:true})}))
    expect(waiting).toMatchObject({tone:'attention',needsYou:true,label:['Attend ta réponse','Waiting for your answer'],steps:{ship:'blocked'}})
    expect(memberState(activity(),evidence({ship:ship({round:6,verdict:'non-vide',stopped:true})}))).toMatchObject({needsYou:true,label:['SHIP arrêté après 6 rounds','SHIP stopped after 6 rounds']})
    expect(memberState(activity(),evidence({pr:pr({checks:'FAILURE'})}))).toMatchObject({needsYou:true,label:['Checks rouges sur la PR','PR checks failing']})
    // The agent is still working on it: not yet a request for the user.
    expect(memberState(activity({status:'running'}),evidence({pr:pr({checks:'FAILURE'})})).needsYou).toBe(false)
    expect(memberState(activity(),evidence({ship:ship({interrupted:true,round:2})}))).toMatchObject({needsYou:true,label:['Round SHIP sans rapport','SHIP round without report']})
    expect(memberState(activity(),evidence({ship:ship({verdict:'non-vide',round:2})}))).toMatchObject({needsYou:true,label:['SHIP : points ouverts','SHIP: open findings']})
    expect(memberState(activity(),evidence({ship:ship({verdict:'vide',final:true,blocking:true,grade:'C'})}))).toMatchObject({tone:'attention',needsYou:true,label:['Note de risque bloquante','Risk grade blocks the branch'],steps:{ship:'blocked'}})
  })
  it('does not raise an alarm for round files written by the earlier protocol',()=>{
    expect(memberState(activity(),evidence({ship:ship({legacy:true,round:17}),pr:pr()}),{started:true})).toMatchObject({tone:'idle',needsYou:false,label:['SHIP lancé, verdict illisible','SHIP run, verdict unreadable']})
  })
  it('distinguishes not started, unread reports, PR without SHIP and unverified evidence',()=>{
    expect(memberState(activity({hasTranscript:false}),undefined,{started:false}).label[0]).toBe('Pas encore démarré')
    expect(memberState(activity(),evidence(),{unread:true,started:true})).toMatchObject({needsYou:true,label:['Compte rendu à lire','Report to read']})
    expect(memberState(activity(),evidence({pr:pr()}),{started:true}).label[0]).toBe('PR ouverte, SHIP non lancé')
    expect(memberState(activity(),evidence({pr:pr({localDiffers:true})}),{started:true}).detail?.[0]).toBe('Commits locaux non poussés')
    // No evidence never becomes merged or ready.
    expect(memberState(activity(),undefined,{started:true})).toMatchObject({tone:'idle',needsYou:false})
  })
  it('summarizes attention, review, active and merged separately',()=>{
    const states=[memberState(activity({status:'waiting'}),evidence()),memberState(activity(),evidence({ship:ship({verdict:'vide'})})),memberState(activity({status:'running'}),evidence()),memberState(activity(),evidence({pr:pr({state:'merged'})}))]
    expect(groupSummary(states)).toEqual({needsYou:1,ready:1,active:1,merged:1})
  })
})

describe('SHIP protocol files',()=>{
  const now=10_000_000
  it('separates a running round, an interrupted round and the latest verdict',()=>{
    const ledger=shipLedger('date\tbranche\tcompte\tround\tcloud_session\tledger\n2026-10-20\tfeature/work\tcli\t1\tcse_1\tgrade=B gates=pass important=2 verdict=non-vide\n')
    expect(shipState([{name:'round-1.md',mtimeMs:1},{name:'report-1.md',mtimeMs:2},{name:'round-2.md',mtimeMs:now-60000}],ledger,now)).toMatchObject({round:2,running:true,verdict:undefined})
    expect(shipState([{name:'round-1.md',mtimeMs:1},{name:'report-1.md',mtimeMs:2},{name:'round-2.md',mtimeMs:now-50*60000}],ledger,now)).toMatchObject({running:false,interrupted:true})
    expect(shipState([{name:'round-1.md',mtimeMs:1},{name:'report-1.md',mtimeMs:2}],ledger,now)).toMatchObject({round:1,verdict:'non-vide',important:2,grade:'B'})
  })
  it('keeps round-only folders from the earlier protocol apart from a fresh interrupted round',()=>{
    const day=24*60*60*1000,late=Date.parse('2026-10-20T12:00:00Z')
    expect(shipState([{name:'round-1.md',mtimeMs:late-3*day},{name:'round-17.md',mtimeMs:late-2*day}],[],late)).toMatchObject({round:17,legacy:true,interrupted:false,running:false})
    expect(shipState([{name:'round-1.md',mtimeMs:late-2*60*60*1000}],[],late)).toMatchObject({legacy:false,interrupted:true})
    expect(shipState([{name:'report-1.md',mtimeMs:1},{name:'round-2.md',mtimeMs:late-2*day}],[],late)).toMatchObject({legacy:false,interrupted:true})
  })
  it('reads Blocking items only from a final grade written after the last report',()=>{
    const ledger=shipLedger('h\nd\tb\tcli\t2\tcse\tverdict=vide\n')
    expect(shipState([{name:'report-2.md',mtimeMs:1000},{name:'grade.md',mtimeMs:2000}],ledger,now,undefined,'C',true)).toMatchObject({final:true,blocking:true})
    expect(shipState([{name:'report-2.md',mtimeMs:3000},{name:'grade.md',mtimeMs:2000}],ledger,now,undefined,'C',true)).toMatchObject({final:false,blocking:false})
  })
  it('does not reuse a final grade while a newer round is awaiting its report',()=>{
    const files=[{name:'report-2.md',mtimeMs:1000},{name:'grade.md',mtimeMs:2000},{name:'round-3.md',mtimeMs:now-1000}]
    expect(shipState(files,shipLedger('h\nd\tb\tcli\t2\tcse\tgrade=A verdict=vide\n'),now,undefined,'A')).toMatchObject({round:3,running:true,final:false,grade:undefined})
    expect(shipState(files,shipLedger('h\nd\tb\tcli\t3\tcse\tgrade=B verdict=vide\n'),now,undefined,'A')).toMatchObject({round:3,running:false,final:false,grade:'B'})
  })
  it('never treats an older ledger line or a failed gate as an empty latest round',()=>{
    const ledger=shipLedger('h\n2026-10-20\tfeature/work\tcli\t1\tcse\tgates=pass verdict=vide\n')
    expect(shipState([{name:'report-2.md',mtimeMs:5}],ledger,now)?.verdict).toBeUndefined()
    expect(shipState([],shipLedger('h\nd\tfeature/work\tcli\t1\tcse\tgates=fail verdict=vide\n'),now)?.verdict).toBe('non-vide')
  })
  it('reports stop after six rounds, final grade, smoke rounds and commits after the last report',()=>{
    expect(shipState([{name:'report-6.md',mtimeMs:5}],shipLedger('h\nd\tb\tcli\t6\tcse\tverdict=non-vide\n'),now)?.stopped).toBe(true)
    const final=shipState([{name:'report-2.md',mtimeMs:1000},{name:'grade.md',mtimeMs:2000}],shipLedger('h\nd\tb\tcli\t2\tcse\tgrade=A verdict=vide\n'),now,10,'C')
    expect(final).toMatchObject({final:true,grade:'C',commitsAfter:false})
    expect(shipState([{name:'report-2.md',mtimeMs:1000}],shipLedger('h\nd\tb\tcli\t2-smoke\tcse\tgates=pass verdict=vide\n'),now,100)).toMatchObject({round:2,verdict:'vide',commitsAfter:true})
  })
})

describe('Pull request evidence',()=>{
  const head='a'.repeat(40),other='b'.repeat(40)
  const node=(patch:Record<string,unknown>={})=>({number:1,url:'https://github.com/team/app/pull/1',state:'MERGED',isDraft:false,headRefName:'feature/work',headRefOid:head,baseRefName:'dev',mergedAt:'2026-10-20T00:00:00Z',updatedAt:'2026-10-20T00:00:00Z',reviewDecision:null,mergeStateStatus:'UNKNOWN',commits:{nodes:[{commit:{oid:head,statusCheckRollup:{state:'SUCCESS'}}}]},...patch})
  it('prefers the open PR, binds checks to its head and reports unpushed local commits',()=>{
    const value={data:{repository:{b0:{nodes:[node(),node({number:2,url:'https://github.com/team/app/pull/2',state:'OPEN',headRefOid:other,commits:{nodes:[{commit:{oid:head,statusCheckRollup:{state:'FAILURE'}}}]}})]}}}}
    const result=memberPullRequests(value,new Map([['b0','feature/work']]),new Map([['feature/work',head]])).get('feature/work')!
    expect(result).toMatchObject({number:2,state:'open',checks:'UNKNOWN',localDiffers:true})
  })
  it('ignores rows for another branch or a non-GitHub URL',()=>{
    const value={data:{repository:{b0:{nodes:[node({headRefName:'other'}),node({url:'https://evil.test/pull/1'})]}}}}
    expect(memberPullRequests(value,new Map([['b0','feature/work']]),new Map()).size).toBe(0)
    expect(()=>memberPullRequests({data:{}},new Map([['b0','x']]),new Map())).toThrow()
  })
})

const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})
function setup() {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'apex-group-')));dirs.push(dir)
  const root=join(dir,'runs'),work=join(dir,'worktree'),base=join(dir,'base');mkdirSync(join(root,'feature-work'),{recursive:true});mkdirSync(work);mkdirSync(base)
  writeFileSync(join(root,'ledger.tsv'),'date\tbranche\tcompte\tround\tcloud_session\tledger\n2026-10-20\tfeature/work\tcli\t1\tcse_1\tgrade=B gates=pass verdict=vide\n')
  writeFileSync(join(root,'feature-work','round-1.md'),'intent');writeFileSync(join(root,'feature-work','report-1.md'),'report')
  utimesSync(join(root,'feature-work','report-1.md'),new Date(2000_000),new Date(2000_000))
  let head='c'.repeat(40),now=3000_000
  const git=vi.fn<DeliveryGit>(async(cwd,args)=>{
    if(args[0]==='rev-parse')return cwd===base?'dev\n':'feature/work\n'
    if(args[0]==='log')return `${head} 1000\n`
    if(args[0]==='status')return ''
    if(args[0]==='remote')return 'git@github.com:team/app.git'
    throw Error('Unexpected Git command')
  })
  const remoteHead=head
  const github=vi.fn(async(_args:string[]):Promise<unknown>=>({data:{repository:{b0:{nodes:[{number:7,url:'https://github.com/team/app/pull/7',state:'OPEN',isDraft:false,headRefName:'feature/work',headRefOid:remoteHead,baseRefName:'dev',updatedAt:'2026-10-20T00:00:00Z',reviewDecision:null,mergeStateStatus:'CLEAN',commits:{nodes:[{commit:{oid:remoteHead,statusCheckRollup:{state:'SUCCESS'}}}]}}]}}}}))
  let members:SessionSummary[]|undefined=[summary({id:'worker',cwd:work}),summary({id:'base',cwd:base})]
  const service=new GroupStatus({members:id=>id==='organizer'?members:undefined,shipRoot:root,git,github,shipRequested:id=>id==='worker',now:()=>now})
  return {service,git,github,root,work,base,setMembers:(next:SessionSummary[]|undefined)=>{members=next},setHead:(value:string)=>{head=value},advance:(ms:number)=>{now+=ms}}
}
describe('Organizer evidence service',()=>{
  it('never attaches a different PR just because an old conversation used its checkout',async()=>{
    const t=setup(),remember=vi.fn(),assigned='https://github.com/team/app/pull/11'
    const members=[summary({id:'first',cwd:t.work}),summary({id:'second',cwd:t.base})]
    const service=new GroupStatus({members:()=>members,organizerCwd:()=>t.base,git:t.git,github:t.github,remember,
      links:id=>id==='first'?[assigned]:[],states:async()=>[{url:assigned,repository:'team/app',number:11,state:'merged',base:'dev'}]})
    const group=await service.get('organizer')
    expect(group.pullRequests?.map(pr=>pr.number)).toEqual([11])
    expect(group.members[0].pullRequests?.[0].state).toBe('merged')
    expect(remember).not.toHaveBeenCalled()
  })
  it('compares cached PR evidence with the current local head',async()=>{
    const t=setup()
    expect((await t.service.get('organizer')).members[0].pr?.localDiffers).toBe(false)
    t.setHead('d'.repeat(40));t.advance(16000)
    expect((await t.service.get('organizer')).members[0].pr?.localDiffers).toBe(true)
  })
  it('keeps same-named branches in different repositories and worktrees independent',async()=>{
    const t=setup(),first='c'.repeat(40),second='d'.repeat(40)
    t.setMembers([summary({id:'first',cwd:t.work}),summary({id:'second',cwd:t.base})])
    t.git.mockImplementation(async(cwd,args)=>args[0]==='rev-parse'?'feature/work\n':args[0]==='log'?`${cwd===t.work?first:second} 1000\n`:args[0]==='remote'?`git@github.com:${cwd===t.work?'team':'other'}/app.git`:'')
    t.github.mockImplementation(async args=>{
      const owner=args.includes('owner=other')?'other':'team',head=owner==='other'?second:first
      return {data:{repository:{b0:{nodes:[{number:7,url:`https://github.com/${owner}/app/pull/7`,state:'OPEN',headRefName:'feature/work',headRefOid:head,baseRefName:'dev',commits:{nodes:[{commit:{oid:head,statusCheckRollup:{state:'SUCCESS'}}}]}}]}}}}
    })
    expect((await t.service.get('organizer')).members.map(member=>member.pr?.localDiffers)).toEqual([false,false])
    t.git.mockImplementation(async(cwd,args)=>args[0]==='rev-parse'?'feature/work\n':args[0]==='log'?`${cwd===t.work?first:second} 1000\n`:args[0]==='remote'?'git@github.com:team/app.git':'')
    t.advance(31000)
    expect((await t.service.get('organizer')).members.map(member=>member.pr?.localDiffers)).toEqual([false,true])
  })
  it('counts only nonempty regular screenshots and distinguishes old captures from current local commits',async()=>{
    const t=setup(),shots=join(t.root,'feature-work','shots');mkdirSync(shots)
    writeFileSync(join(shots,'desktop.png'),'fixture');writeFileSync(join(shots,'phone.webp'),'fixture')
    writeFileSync(join(shots,'empty.png'),'');writeFileSync(join(shots,'notes.md'),'not an image');mkdirSync(join(shots,'nested.png'))
    symlinkSync(join(shots,'desktop.png'),join(shots,'linked.png'))
    for(const name of ['desktop.png','phone.webp'])utimesSync(join(shots,name),new Date(500000),new Date(500000))
    const first=(await t.service.get('organizer')).members.find(member=>member.id==='worker')!
    expect(first.ship?.captures).toEqual({count:2,at:500000,stale:true})
    utimesSync(join(shots,'phone.webp'),new Date(2000000),new Date(2000000))
    expect((await t.service.get('organizer')).members.find(member=>member.id==='worker')?.ship?.captures).toEqual({count:2,at:2000000,stale:false})
    rmSync(shots,{recursive:true});symlinkSync(t.root,shots)
    expect((await t.service.get('organizer')).members.find(member=>member.id==='worker')?.ship?.captures).toBeUndefined()
  })
  it('reads branch, PR and SHIP evidence read-only, passing branch names only as GraphQL variables',async()=>{
    const t=setup(),result=await t.service.get('organizer')
    expect(result.members.find(member=>member.id==='worker')).toMatchObject({branch:'feature/work',pr:{number:7,state:'open'},ship:{round:1,verdict:'vide',grade:'B'},shipRequested:true})
    expect(result.members.find(member=>member.id==='base')).toMatchObject({branch:undefined,pr:undefined,ship:undefined})
    const args=t.github.mock.calls[0][0]
    expect(args).toContain('b0=feature/work');expect(args.find(arg=>arg.startsWith('query='))).not.toContain('feature/work')
    expect(t.git.mock.calls.every(([,args])=>['rev-parse','log','status','remote'].includes(args[0]))).toBe(true)
  })
  it('coalesces concurrent reads and keeps GitHub failure explicit',async()=>{
    const t=setup();t.github.mockRejectedValue(Error('offline'))
    const [first,second]=[t.service.get('organizer'),t.service.get('organizer')]
    expect(first).toBe(second)
    const result=await first
    expect(result.warnings).toContainEqual(['GitHub indisponible : état des PR non vérifié.','GitHub unavailable: PR state not verified.'])
    expect(result.members.find(member=>member.id==='worker')).toMatchObject({prUnavailable:true,pr:undefined,ship:{verdict:'vide'}})
  })
  it('rejects unknown organizers and bounds large groups',async()=>{
    const t=setup();await expect(t.service.get('missing')).rejects.toThrow('introuvable')
    t.setMembers(Array.from({length:45},(_,index)=>summary({id:`m${index}`,cwd:'/missing'})))
    const result=await t.service.get('organizer')
    expect(result.members).toHaveLength(45);expect(result.truncated).toBe(true)
    expect(result.members[0].gitUnavailable).toBe(true)
  })
})
