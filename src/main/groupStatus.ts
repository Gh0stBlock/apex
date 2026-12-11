import {pullRequestRef} from '../shared/pullRequests'
import type {PlanStep} from '../shared/progress'
import {lstat,readdir,readFile,realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {deliveryRepository,deliverySha} from '../shared/delivery'
import type {GroupPullRequest,GroupMemberEvidence,GroupStatusSnapshot,MemberPullRequest,ShipState} from '../shared/groupStatus'
import type {SessionSummary} from '../shared/types'
import {readDeliveryGh,readDeliveryGit,deliveryDirty,type DeliveryGit} from './deliveryGit'

type Github=(args:string[])=>Promise<unknown>
interface Deps {
  members:(id:string)=>SessionSummary[]|undefined
  organizerCwd?:(id:string)=>string|undefined
  links?:(id:string)=>readonly string[]
  states?:(urls:readonly string[])=>Promise<GroupPullRequest[]>
  remember?:(id:string,url:string)=>void
  latestReply?:(id:string)=>Promise<string|undefined>
  plan?:(id:string)=>PlanStep[]|undefined
  shipRequested?:(id:string)=>boolean
  shipRoot?:string
  git?:DeliveryGit
  github?:Github
  now?:()=>number
}
interface Local {branch?:string;head?:string;headAt?:number;repository?:string;changed?:number;unavailable?:boolean}
const BASES=new Set(['dev','develop','staging','main','master','HEAD'])
const MAX_MEMBERS=40,MAX_BRANCHES=30
const RUNNING_FOR=45*60*1000,LEGACY_AFTER=24*60*60*1000
const clean=(value:unknown,length=200)=>typeof value==='string'?value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,' ').slice(0,length):''

export interface LedgerRow {branch:string;round:number;smoke:boolean;fields:string}
export function shipLedger(text:string):LedgerRow[] {
  return text.split('\n').slice(1).flatMap(line=>{
    const [date,branch,,round,,...rest]=line.split('\t')
    const match=/^(\d{1,2})(-smoke)?$/.exec(round ?? '')
    return date && branch && match?[{branch,round:Number(match[1]),smoke:!!match[2],fields:rest.join('\t')}]:[]
  })
}
/** Read-only interpretation of the SHIP protocol's per-branch files and shared ledger. */
export function shipState(files:{name:string;mtimeMs:number}[],ledger:LedgerRow[],now:number,headAt?:number,finalGrade?:'A'|'B'|'C',finalBlocking=false):ShipState|undefined {
  const rounds=new Map<number,number>(),reports=new Map<number,number>()
  for(const file of files) {
    const round=/^round-(\d{1,2})\.md$/.exec(file.name),report=/^report-(\d{1,2})\.md$/.exec(file.name)
    if(round)rounds.set(Number(round[1]),file.mtimeMs)
    if(report)reports.set(Number(report[1]),file.mtimeMs)
  }
  if(!rounds.size && !reports.size && !ledger.length)return undefined
  const latest=Math.max(0,...rounds.keys(),...reports.keys(),...ledger.map(row=>row.round))
  // The verdict must belong to the latest round; an older ledger line says nothing about a newer report.
  const last=ledger.filter(row=>row.round===latest).at(-1),answered=reports.has(latest) || !!last
  const pending=rounds.has(latest) && !answered,age=pending?now-rounds.get(latest)!:0
  const verdict=/verdict=(vide|non-vide)/.exec(last?.fields ?? '')?.[1] as ShipState['verdict']
  const important=/important=(\d+)/.exec(last?.fields ?? '')?.[1],gates=/gates=(pass|fail)/.exec(last?.fields ?? '')?.[1] as ShipState['gates']
  const ledgerGrade=/grade=([ABC])/.exec(last?.fields ?? '')?.[1] as ShipState['grade']
  const reportAt=Math.max(0,...reports.values()),gradeFile=files.find(file=>file.name==='grade.md')
  // A failed gate is never an empty round, whatever the verdict text says.
  const effective=pending?undefined:gates==='fail' && verdict==='vide'?'non-vide':verdict
  // The earlier protocol wrote round files only. Without any report or ledger line, an old round is not an interruption.
  const legacy=pending && age>=LEGACY_AFTER && !reports.size && !ledger.length
  const final=!pending && reports.has(latest) && !!gradeFile && gradeFile.mtimeMs>=Math.max(reportAt,rounds.get(latest) ?? 0) && reportAt>0
  return {
    round:latest,running:pending && age<RUNNING_FOR,interrupted:pending && age>=RUNNING_FOR && !legacy,legacy,blocking:final && finalBlocking,
    verdict:effective,important:important?Number(important):undefined,gates,
    grade:(final?finalGrade:undefined) ?? ledgerGrade,
    final,
    stopped:!pending && latest>=6 && effective==='non-vide',
    commitsAfter:!pending && effective==='vide' && !!headAt && reportAt>0 && headAt*1000>reportAt+60000,
    at:Math.max(reportAt,...rounds.values()) || undefined
  }
}
type PullRequestObservation=MemberPullRequest & {head:string}
export function memberPullRequests(value:any,aliases:Map<string,string>,heads:Map<string,string|undefined>):Map<string,PullRequestObservation> {
  const repo=value?.data?.repository,result=new Map<string,PullRequestObservation>()
  if(!repo)throw Error('État GitHub non confirmé')
  for(const [alias,branch] of aliases) {
    const nodes=repo[alias]?.nodes
    if(!Array.isArray(nodes))throw Error('État GitHub non confirmé')
    const valid=nodes.filter((row:any)=>Number.isSafeInteger(row?.number) && typeof row.url==='string' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(row.url) && ['OPEN','MERGED','CLOSED'].includes(row.state) && row.headRefName===branch && deliverySha(row.headRefOid))
    const row=valid.find((pr:any)=>pr.state==='OPEN') ?? valid.sort((a:any,b:any)=>Date.parse(b.updatedAt)-Date.parse(a.updatedAt))[0]
    if(!row)continue
    const commit=row.commits?.nodes?.at(-1)?.commit,raw=commit?.oid===row.headRefOid?commit?.statusCheckRollup?.state:undefined
    result.set(branch,{number:row.number,url:row.url,state:row.state==='MERGED'?'merged':row.state==='CLOSED'?'closed':row.isDraft?'draft':'open',base:clean(row.baseRefName,100),
      checks:raw==='SUCCESS'?'SUCCESS':['FAILURE','ERROR'].includes(raw)?'FAILURE':['PENDING','EXPECTED'].includes(raw)?'PENDING':'UNKNOWN',
      review:clean(row.reviewDecision,40),mergeState:clean(row.mergeStateStatus,40),mergedAt:Date.parse(row.mergedAt) || undefined,
      head:row.headRefOid,localDiffers:!!heads.get(branch) && heads.get(branch)!==row.headRefOid && row.state==='OPEN'})
  }
  return result
}

/** Bounded read-only evidence for an organizer's grouped conversations. Never fetches, pushes, launches SHIP or a model. */
export class GroupStatus {
  private locals=new Map<string,{at:number;value:Promise<Local>}>()
  private prs=new Map<string,{at:number;value:Promise<Map<string,PullRequestObservation>>}>()
  private ledger?:{stamp:string;rows:LedgerRow[]}
  private requests=new Map<string,Promise<GroupStatusSnapshot>>()
  private now:()=>number
  private git:DeliveryGit
  private github:Github
  constructor(private deps:Deps) {this.now=deps.now ?? Date.now;this.git=deps.git ?? readDeliveryGit;this.github=deps.github ?? readDeliveryGh}
  get(id:string):Promise<GroupStatusSnapshot> {
    const pending=this.requests.get(id);if(pending)return pending
    const task=this.read(id).finally(()=>this.requests.delete(id));this.requests.set(id,task);return task
  }
  private local(cwd:string):Promise<Local> {
    const known=this.locals.get(cwd);if(known && this.now()-known.at<15000)return known.value
    const value=(async():Promise<Local>=>{
      try {
        const path=await realpath(cwd)
        const [branch,line,status,origin]=await Promise.all([this.git(path,['rev-parse','--abbrev-ref','HEAD']),this.git(path,['log','-1','--format=%H %ct']),this.git(path,['status','--porcelain=v1','-z','--untracked-files=normal']),this.git(path,['remote','get-url','origin']).catch(()=>'')])
        const [head,at]=line.trim().split(' '),dirty=deliveryDirty(status),name=branch.trim()
        return {branch:/^[\w./-]{1,250}$/.test(name) && !BASES.has(name)?name:undefined,head:deliverySha(head)?head:undefined,headAt:Number(at) || undefined,repository:deliveryRepository(origin),changed:dirty.changed+dirty.untracked}
      }catch{return {unavailable:true}}
    })()
    this.locals.set(cwd,{at:this.now(),value});while(this.locals.size>200)this.locals.delete(this.locals.keys().next().value!)
    return value
  }
  private pullRequests(repository:string,branches:string[]):Promise<Map<string,PullRequestObservation>> {
    const key=`${repository.toLowerCase()}\n${[...branches].sort().join('\n')}`,known=this.prs.get(key)
    if(known && this.now()-known.at<30000)return known.value
    const aliases=new Map(branches.slice(0,MAX_BRANCHES).map((branch,index)=>[`b${index}`,branch]))
    const fields='nodes{number url state isDraft headRefName headRefOid baseRefName mergedAt updatedAt reviewDecision mergeStateStatus commits(last:1){nodes{commit{oid statusCheckRollup{state}}}}}'
    const query=`query($owner:String!,$name:String!${[...aliases.keys()].map(alias=>`,$${alias}:String!`).join('')}){repository(owner:$owner,name:$name){${[...aliases.keys()].map(alias=>`${alias}:pullRequests(headRefName:$${alias},first:5,states:[OPEN,MERGED,CLOSED],orderBy:{field:UPDATED_AT,direction:DESC}){${fields}}`).join(' ')}}}`
    const [owner,name]=repository.split('/')
    // Branch names travel as GraphQL variables, never interpolated into the query.
    const value=this.github(['api','graphql','-f',`query=${query}`,'-F',`owner=${owner}`,'-F',`name=${name}`,...[...aliases].flatMap(([alias,branch])=>['-f',`${alias}=${branch}`])]).then(raw=>memberPullRequests(raw,aliases,new Map()))
    this.prs.set(key,{at:this.now(),value});while(this.prs.size>50)this.prs.delete(this.prs.keys().next().value!)
    value.catch(()=>{if(this.prs.get(key)?.value===value)this.prs.delete(key)})
    return value
  }
  private async ledgerRows(root:string):Promise<LedgerRow[]> {
    try {
      const path=join(root,'ledger.tsv'),info=await lstat(path)
      if(!info.isFile() || info.size>4*1024*1024)return []
      const stamp=`${info.size}:${info.mtimeMs}`
      if(this.ledger?.stamp!==stamp)this.ledger={stamp,rows:shipLedger(await readFile(path,'utf8'))}
      return this.ledger.rows
    }catch{return []}
  }
  private async ship(branch:string,headAt?:number):Promise<ShipState|undefined> {
    const root=this.deps.shipRoot
    if(!root)return undefined
    const slug=branch.replace(/\//g,'-')
    if(!/^[\w.-]{1,250}$/.test(slug) || slug.startsWith('.'))return undefined
    const dir=join(root,slug),rows=(await this.ledgerRows(root)).filter(row=>row.branch===branch)
    const files:{name:string;mtimeMs:number}[]=[];let grade:'A'|'B'|'C'|undefined,blocking=false
    try {
      const info=await lstat(dir)
      if(info.isDirectory() && !info.isSymbolicLink())for(const name of (await readdir(dir)).slice(0,300)) {
        if(!/^(?:round-\d{1,2}|report-\d{1,2}|grade)\.md$/.test(name))continue
        const entry=await lstat(join(dir,name));if(entry.isFile())files.push({name,mtimeMs:entry.mtimeMs})
        if(name==='grade.md' && entry.size<64*1024) {
          const text=await readFile(join(dir,name),'utf8')
          grade=/Risk grade:\s*([ABC])\b/.exec(text)?.[1] as typeof grade
          // A grade report may hold a "**Blocking:**" list when the branch must not be merged yet.
          blocking=/^\*\*Blocking:\*\*/m.test(text)
        }
      }
    }catch { /* No run folder: SHIP was not launched for this branch, or only the ledger knows it. */ }
    const state=shipState(files,rows,this.now(),headAt,grade,blocking)
    if(state)state.captures=await this.captures(dir,headAt)
    return state
  }
  private async captures(dir:string,headAt?:number):Promise<ShipState['captures']> {
    try {
      if(!(await lstat(dir)).isDirectory())return undefined
      const shots=join(dir,'shots'),info=await lstat(shots)
      if(!info.isDirectory())return undefined
      let count=0,at=0
      for(const name of (await readdir(shots)).slice(0,100)) {
        if(!/\.(?:png|jpe?g|webp|gif|avif)$/i.test(name))continue
        const file=await lstat(join(shots,name))
        if(file.isFile() && file.size>0){count++;at=Math.max(at,file.mtimeMs)}
      }
      return count?{count,at,stale:!!headAt && headAt*1000>at+60000}:undefined
    }catch{return undefined}
  }
  private async read(id:string):Promise<GroupStatusSnapshot> {
    const all=this.deps.members(id)
    if(!all)throw Error('Groupe introuvable')
    const members=all.slice(0,MAX_MEMBERS),warnings:[string,string][]=[]
    const linked=new Map(all.map(member=>[member.id,this.deps.links?.(member.id) ?? []]))
    const folders=new Map<string,number>()
    const organizerCwd=this.deps.organizerCwd?.(id)
    if(organizerCwd)folders.set(organizerCwd,1)
    for(const member of all)folders.set(member.cwd,(folders.get(member.cwd) ?? 0)+1)
    const locals=new Map<string,Local>()
    for(const member of members)locals.set(member.id,await this.local(member.cwd))
    const byRepo=new Map<string,Set<string>>()
    for(const local of locals.values())if(local.repository && local.branch){
      const set=byRepo.get(local.repository) ?? new Set<string>();set.add(local.branch);byRepo.set(local.repository,set)
    }
    const prs=new Map<string,Map<string,PullRequestObservation>>(),failed=new Set<string>()
    await Promise.all([...byRepo].map(async([repository,branches])=>{
      try{prs.set(repository,await this.pullRequests(repository,[...branches]))}
      catch{failed.add(repository)}
    }))
    if(failed.size)warnings.push(['GitHub indisponible : état des PR non vérifié.','GitHub unavailable: PR state not verified.'])
    if([...locals.values()].some(local=>local.unavailable))warnings.push(['Certains dossiers de travail n’ont pas pu être lus.','Some working folders could not be read.'])
    const evidence:GroupMemberEvidence[]=[]
    for(const member of members) {
      const local=locals.get(member.id)!
      const observed=local.repository && local.branch?prs.get(local.repository)?.get(local.branch):undefined
      const identities=linked.get(member.id) ?? []
      const matched=observed && identities.some(url=>url.toLowerCase()===observed.url.toLowerCase())
      // A shared checkout or a reused branch cannot establish which conversation owns its PR.
      const attributable=matched || (!identities.length && folders.get(member.cwd)===1)
      let pr:MemberPullRequest|undefined
      if(observed && attributable){const {head,...remote}=observed;pr={...remote,localDiffers:!!local.head && local.head!==head && (remote.state==='open' || remote.state==='draft')}}
      evidence.push({id:member.id,branch:attributable?local.branch:undefined,changed:attributable?local.changed:undefined,gitUnavailable:local.unavailable,
        pr,
        prUnavailable:!!local.repository && failed.has(local.repository),
        ship:attributable && local.branch?await this.ship(local.branch,local.headAt):undefined,
        shipRequested:this.deps.shipRequested?.(member.id)})
    }
    const tracked=new Map<string,GroupPullRequest>()
    for(const row of evidence) {
      if(!row.pr)continue
      const ref=pullRequestRef(row.pr.url)
      if(ref) {
        tracked.set(ref.url.toLowerCase(),{...ref,state:row.pr.state,base:row.pr.base})
        linked.set(row.id,[...(linked.get(row.id) ?? []),ref.url])
        this.deps.remember?.(row.id,ref.url)
      }
    }
    const urls=new Set([...(this.deps.links?.(id) ?? []),...[...linked.values()].flat()].map(url=>url.toLowerCase()))
    const missing=[...urls].filter(url=>!tracked.has(url))
    for(const pr of await this.deps.states?.(missing) ?? []) tracked.set(pr.url.toLowerCase(),pr)
    const byMember=new Map(evidence.map(row=>[row.id,row]))
    for(const member of all) {
      const row=byMember.get(member.id) ?? {id:member.id}
      row.plan=this.deps.plan?.(member.id)
      if(!row.plan?.some(step=>step.status==='in_progress'))row.latestReply=await this.deps.latestReply?.(member.id)
      row.pullRequests=[...new Set((linked.get(member.id) ?? []).map(url=>url.toLowerCase()))].flatMap(key=>tracked.get(key) ?? [])
      byMember.set(row.id,row)
    }
    return {organizerId:id,checkedAt:this.now(),members:[...byMember.values()],pullRequests:[...tracked.values()],truncated:all.length>MAX_MEMBERS,warnings}
  }
}
