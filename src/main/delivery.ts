import {autofixNote,deliveryContains,deliveryLocalItem,deliveryPrItem,deliverySha,type DeliveryBranch,type DeliveryDeployment,type DeliveryEnvironment,type DeliveryHistory,type DeliveryPullRequest,type DeliveryRemote,type DeliverySnapshot} from '../shared/delivery'
import {pullRequestRef} from '../shared/pullRequests'
import {DeliveryGitCatalog,readDeliveryGh,readDeliveryGit,type DeliveryGit,type DeliverySource} from './deliveryGit'

const tip=`name target{... on Commit{oid history(first:100){nodes{oid} pageInfo{hasNextPage}}}}`
export const DELIVERY_QUERY=`query($owner:String!,$name:String!){viewer{login} repository(owner:$owner,name:$name){nameWithOwner
dev:ref(qualifiedName:"refs/heads/dev"){${tip}} develop:ref(qualifiedName:"refs/heads/develop"){${tip}}
staging:ref(qualifiedName:"refs/heads/staging"){${tip}} production:ref(qualifiedName:"refs/heads/main"){${tip}} master:ref(qualifiedName:"refs/heads/master"){${tip}}
open:pullRequests(first:40,states:OPEN,orderBy:{field:UPDATED_AT,direction:DESC}){pageInfo{hasNextPage} nodes{...Work}}
published:pullRequests(first:100,states:[OPEN,CLOSED,MERGED],orderBy:{field:UPDATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} nodes{headRefName headRefOid}}
merged:pullRequests(first:60,states:MERGED,orderBy:{field:UPDATED_AT,direction:DESC}){pageInfo{hasNextPage} nodes{...Work}}}}
fragment Work on PullRequest{number title url state headRefName headRefOid baseRefName isDraft mergedAt updatedAt mergeable mergeStateStatus reviewDecision mergeCommit{oid} author{login} assignees(first:20){nodes{login}} labels(first:40){nodes{name}} body commits(last:1){nodes{commit{oid statusCheckRollup{state}}}}}`

const clean=(value:unknown,length=240)=>typeof value==='string'?value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\u2014/g,'-').slice(0,length):''
const date=(value:unknown)=>typeof value==='string' && Number.isFinite(Date.parse(value))?Date.parse(value):0
type Github=(args:string[])=>Promise<unknown>
function branch(value:any,expected:string):DeliveryBranch|undefined {
  if(value?.name!==expected || !deliverySha(value.target?.oid))return undefined
  const history=value.target.history
  return {name:expected,sha:value.target.oid,commits:Array.isArray(history?.nodes)?history.nodes.map((node:any)=>node?.oid).filter(deliverySha).slice(0,100):[],complete:history?.pageInfo?.hasNextPage===false}
}
export function deliveryRemote(value:any,repository:string):DeliveryRemote {
  const data=value?.data,repo=data?.repository
  if(!repo || repo.nameWithOwner?.toLowerCase()!==repository.toLowerCase() || !Array.isArray(repo.open?.nodes) || !Array.isArray(repo.merged?.nodes))throw Error('État GitHub non confirmé')
  const prs:DeliveryPullRequest[]=[]
  for(const row of [...repo.open.nodes,...repo.merged.nodes]) {
    const ref=typeof row?.url==='string'?pullRequestRef(row.url):undefined
    if(!ref || ref.repository.toLowerCase()!==repository.toLowerCase() || ref.number!==row.number || !deliverySha(row.headRefOid) || !['OPEN','MERGED'].includes(row.state))continue
    const last=row.commits?.nodes?.at(-1)?.commit,state=last?.statusCheckRollup?.state
    const checks:DeliveryPullRequest['checks']=state==='SUCCESS'?'SUCCESS':['FAILURE','ERROR'].includes(state)?'FAILURE':['PENDING','EXPECTED'].includes(state)?'PENDING':'UNKNOWN'
    const labels=Array.isArray(row.labels?.nodes)?row.labels.nodes.map((label:any)=>clean(label?.name,100)):[]
    prs.push({number:row.number,title:clean(row.title),url:ref.url,branch:clean(row.headRefName,256),head:row.headRefOid,base:clean(row.baseRefName,256),merged:row.state==='MERGED',mergeSha:deliverySha(row.mergeCommit?.oid)?row.mergeCommit.oid:undefined,draft:row.isDraft===true,author:clean(row.author?.login,100),assignees:Array.isArray(row.assignees?.nodes)?row.assignees.nodes.map((actor:any)=>clean(actor?.login,100)).filter(Boolean):[],updatedAt:date(row.updatedAt),mergedAt:date(row.mergedAt) || undefined,checks,checkHead:deliverySha(last?.oid)?last.oid:undefined,review:clean(row.reviewDecision,40),mergeState:clean(row.mergeStateStatus,40),autofix:autofixNote(typeof row.body==='string'?row.body.slice(0,100000):'',labels,row.headRefOid)})
  }
  const dev=branch(repo.dev,'dev') ?? branch(repo.develop,'develop'),staging=branch(repo.staging,'staging'),production=branch(repo.production,'main') ?? branch(repo.master,'master')
  return {viewer:clean(data.viewer?.login,100),prs,branches:{dev,staging,production},environments:{staging:{branch:staging?.name,head:staging?.sha},production:{branch:production?.name,head:production?.sha}},partial:repo.open.pageInfo?.hasNextPage===true || repo.merged.pageInfo?.hasNextPage===true,publishedHeads:Array.isArray(repo.published?.nodes)?repo.published.nodes.map((row:any)=>row?.headRefOid).filter(deliverySha):[],publishedBranches:Array.isArray(repo.published?.nodes)?repo.published.nodes.map((row:any)=>clean(row?.headRefName,256)).filter(Boolean):[],headsComplete:repo.published?.pageInfo?.hasNextPage===false}
}
async function environment(github:Github,repository:string,tip:DeliveryBranch|undefined,kind:'staging'|'production'):Promise<DeliveryEnvironment> {
  const result:DeliveryEnvironment={branch:tip?.name,head:tip?.sha}
  if(!tip)return result
  try {
    let records:any[]=[]
    for(const name of kind==='staging'?['staging','Staging']:['Production','production','prod']) {
      const read=await github(['api',`repos/${repository}/deployments?environment=${encodeURIComponent(name)}&per_page=3`])
      if(!Array.isArray(read))throw Error('Deployment list unverified')
      if(read.some(row=>!Number.isSafeInteger(row?.id) || row.id<=0 || !deliverySha(row.sha) || !date(row.created_at) || String(row.environment).toLowerCase()!==name.toLowerCase()))throw Error('Deployment identity unverified')
      records=read.filter(row=>Number.isSafeInteger(row?.id) && row.id>0 && deliverySha(row.sha) && String(row.environment).toLowerCase()===name.toLowerCase())
      if(records.length)break
    }
    const deployments:DeliveryDeployment[]=await Promise.all(records.slice(0,3).map(async record=>{
      try {
        const states:any=await github(['api',`repos/${repository}/deployments/${record.id}/statuses?per_page=5`])
        if(!Array.isArray(states))throw Error('Deployment status unverified')
        const latest=states.some(row=>!date(row?.created_at))?undefined:states.slice().sort((a,b)=>date(b?.created_at)-date(a?.created_at))[0]
        const state=['success','failure','error','pending','queued','in_progress','inactive'].includes(latest?.state)?latest.state:'unknown'
        let url:string|undefined
        try {const parsed=new URL(latest?.environment_url);if(parsed.protocol==='https:' && !parsed.username && !parsed.password){parsed.search='';parsed.hash='';url=parsed.href}}catch { /* No invented deployment URL. */ }
        return {sha:record.sha,state,url,at:date(record.created_at),environment:clean(record.environment,80)}
      }catch{return {sha:record.sha,state:'unknown',at:date(record.created_at),environment:clean(record.environment,80)}}
    }))
    deployments.sort((a,b)=>b.at-a.at);result.latest=deployments[0]
    // Unknown newer outcomes cannot establish that an earlier successful deployment is still active.
    for(const deployment of deployments){if(deployment.state==='unknown')break;if(deployment.state==='success'){result.active=deployment;break}}
    if(result.active) {
      if(result.active.sha===tip.sha)result.history=tip
      else {
        const shas=await github(['api',`repos/${repository}/commits?sha=${result.active.sha}&per_page=100`,'--jq','[.[].sha]'])
        if(Array.isArray(shas))result.history={sha:result.active.sha,commits:shas.filter(deliverySha).slice(0,100),complete:shas.length<100}
      }
    }
  }catch{result.unavailable=true}
  return result
}
interface Deps {enabled?:()=>boolean;sources:()=>DeliverySource[];owner?:(url:string)=>string|undefined;git?:DeliveryGit;github?:Github;now?:()=>number}
export class Deliveries {
  private catalog:DeliveryGitCatalog
  private cache=new Map<string,DeliverySnapshot>()
  private remote=new Map<string,{at:number;value:DeliveryRemote}>()
  private requests=new Map<string,Promise<DeliverySnapshot>>()
  private now:()=>number
  constructor(private deps:Deps) {this.now=deps.now ?? Date.now;this.catalog=new DeliveryGitCatalog(deps.sources,(cwd,args)=>{this.requireEnabled();return (deps.git ?? readDeliveryGit)(cwd,args)},this.now)}
  private enabled():boolean {return this.deps.enabled?.() ?? true}
  private requireEnabled():void {if(!this.enabled())throw Error('Active Delivery dans Réglages pour lire ce suivi.')}
  async repositories(force=false){if(!this.enabled())return {repos:[],partial:false};const result=await this.catalog.repositories(force);return this.enabled()?result:{repos:[],partial:false}}
  snapshot(id:string,force=false):Promise<DeliverySnapshot> {
    if(!this.enabled())return Promise.reject(Error('Active Delivery dans Réglages pour lire ce suivi.'))
    const key=id.toLowerCase(),pending=this.requests.get(key);if(pending)return pending
    const known=this.cache.get(key);if(!force && known && this.now()-known.checkedAt<60000)return Promise.resolve(known)
    const task=this.read(key).finally(()=>this.requests.delete(key));this.requests.set(key,task);return task
  }
  private async read(key:string):Promise<DeliverySnapshot> {
    const found=await this.catalog.repositories(),repository=found.repos.find(repo=>repo.id.toLowerCase()===key)
    this.requireEnabled()
    if(!repository)throw Error('Dépôt GitHub introuvable dans les conversations locales')
    const github:Github=args=>{this.requireEnabled();return (this.deps.github ?? readDeliveryGh)(args)}
    const warnings:string[]=[],localPromise=this.catalog.locals(repository).catch(()=>({items:[],partial:false,unavailable:1}))
    let remote:DeliveryRemote|undefined,stale=false,remoteCheckedAt:number|undefined
    try {
      const [owner,name]=repository.id.split('/')
      const raw:any=await github(['api','graphql','-f',`query=${DELIVERY_QUERY}`,'-F',`owner=${owner}`,'-F',`name=${name}`])
      remote=deliveryRemote(raw,repository.id)
      const current=remote
      // Lightweight older PR heads suppress historical clean worktrees without loading their bodies.
      let page=raw.data.repository.published?.pageInfo
      for(let index=1;page?.hasNextPage && index<3 && typeof page.endCursor==='string' && page.endCursor.length<1024;index++) {
        try {
          const query='query($owner:String!,$name:String!,$cursor:String!){repository(owner:$owner,name:$name){nameWithOwner published:pullRequests(first:100,after:$cursor,states:[OPEN,CLOSED,MERGED],orderBy:{field:UPDATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} nodes{headRefName headRefOid}}}}'
          const more:any=await github(['api','graphql','-f',`query=${query}`,'-F',`owner=${owner}`,'-F',`name=${name}`,'-f',`cursor=${page.endCursor}`])
          const repo=more?.data?.repository
          if(repo?.nameWithOwner?.toLowerCase()!==key || !Array.isArray(repo.published?.nodes))throw Error('Published heads unavailable')
          current.publishedHeads=[...new Set([...(current.publishedHeads ?? []),...repo.published.nodes.map((row:any)=>row?.headRefOid).filter(deliverySha)])]
          current.publishedBranches=[...new Set([...(current.publishedBranches ?? []),...repo.published.nodes.map((row:any)=>clean(row?.headRefName,256)).filter(Boolean)])]
          page=repo.published.pageInfo;current.headsComplete=page?.hasNextPage===false
        }catch{current.headsComplete=false;break}
      }
      const [staging,production]=await Promise.all([environment(github,repository.id,current.branches.staging,'staging'),environment(github,repository.id,current.branches.production,'production')])
      current.environments={staging,production}
      const histories=new Map<string,Promise<DeliveryHistory|undefined>>()
      const history=(sha:string)=>{let request=histories.get(sha);if(!request){request=this.catalog.history(repository,sha);histories.set(sha,request)}return request}
      for(const branch of Object.values(current.branches))if(branch){const local=await history(branch.sha);if(local){branch.commits=[...new Set([...branch.commits,...local.commits])];branch.complete=branch.complete || local.complete}}
      for(const env of [staging,production])if(env.active){const local=await history(env.active.sha);if(local)env.history=env.history?{sha:local.sha,commits:[...new Set([...env.history.commits,...local.commits])],complete:env.history.complete || local.complete}:local}
      remoteCheckedAt=this.now();this.remote.set(key,{at:remoteCheckedAt,value:current})
      while(this.remote.size>24)this.remote.delete(this.remote.keys().next().value!)
      if(staging.unavailable || production.unavailable)warnings.push('Un état de déploiement n’a pas pu être vérifié.')
    }catch {
      const previous=this.remote.get(key);remote=previous?.value;remoteCheckedAt=previous?.at;stale=!!previous
      warnings.push(previous?'GitHub indisponible : dernier état connu affiché.':'GitHub indisponible : PR et déploiements non vérifiés.')
    }
    const local=await localPromise
    this.requireEnabled()
    const sources=this.deps.sources(),sourceIds=new Set(sources.map(source=>source.id))
    const items=remote?.prs.map(pr=>{const owner=this.deps.owner?.(pr.url);return deliveryPrItem(pr,remote!,owner && sourceIds.has(owner)?owner:undefined)}) ?? []
    for(const work of local.items) {
      const matching=remote?.prs.find(pr=>pr.branch===work.branch)
      const source=sources.filter(source=>source.cwd===work.path).sort((a,b)=>b.at-a.at)[0]
      const dirty=work.changed+work.untracked>0,published=matching?.head===work.head || remote?.publishedHeads?.includes(work.head) || Object.values(remote?.branches ?? {}).some(branch=>deliveryContains(branch,work.head)==='confirmed')
      // Dirty changes remain local even when an earlier version of that branch already has a PR.
      const beforePr=!matching && !remote?.publishedBranches?.includes(work.branch) && work.branch!=='HEAD' && !['dev','develop','staging','main','master'].includes(work.branch) && !published && (remote?.headsComplete || (work.ahead ?? 0)>0 || source?.working===true) && deliveryContains(remote?.branches.dev,work.head)!=='confirmed'
      if(dirty || (!published && (work.ahead ?? 0)>0) || beforePr)items.push(deliveryLocalItem(work,source?.title,source?.id))
    }
    if(local.unavailable)warnings.push(`${local.unavailable} worktree(s) local(aux) non vérifié(s).`)
    const result:DeliverySnapshot={repository,viewer:remote?.viewer,checkedAt:this.now(),remoteCheckedAt,stale,partial:found.partial || local.partial || !!remote?.partial || remote?.headsComplete===false,warnings,items:items.sort((a,b)=>b.updatedAt-a.updatedAt),environments:remote?.environments ?? {staging:{},production:{}},remoteUnavailable:!remote}
    this.cache.set(key,result);while(this.cache.size>24)this.cache.delete(this.cache.keys().next().value!)
    return result
  }
}
