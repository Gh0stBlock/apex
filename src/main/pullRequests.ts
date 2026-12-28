import {open, stat} from 'node:fs/promises'
import {readDeliveryGh} from './deliveryGit'
import {completeLines} from './transcripts'
import {pullRequestRef, pullRequestUrls, transcriptReferenceTexts, type PullRequestRef, type PullRequestSnapshot, type PullRequestStatus} from '../shared/pullRequests'

interface ReferenceSource {paths: string[]; texts: string[]}
interface Deps {
  source: (id: string) => ReferenceSource | undefined
  read?: (ref: PullRequestRef) => Promise<unknown>
  readBatch?: (refs: PullRequestRef[]) => Promise<Map<number,unknown>>
  now?: () => number
}
const TTL = 60_000
const MAX_CACHE = 512
const HEAD_BYTES = 64 * 1024
const TAIL_BYTES = 256 * 1024

function boundedSet<K,V>(map: Map<K,V>, key: K, value: V): void {
  map.delete(key);map.set(key,value)
  while (map.size>MAX_CACHE) map.delete(map.keys().next().value!)
}

export function verifiedPullRequest(ref: PullRequestRef, value: any, checkedAt: number): PullRequestStatus {
  const identity=typeof value?.html_url==='string' ? pullRequestRef(value.html_url) : undefined
  if (!identity || identity.url.toLowerCase()!==ref.url.toLowerCase() || value.number!==ref.number || !['open','closed'].includes(value.state) || typeof value.draft!=='boolean') throw new Error('Invalid GitHub PR identity')
  const branch=(name: unknown): string => {
    if (typeof name!=='string' || !name || name.length>255 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(name)) throw new Error('Invalid GitHub branch')
    return name
  }
  const merged=value.merged_at!==null && typeof value.merged_at==='string' && Number.isFinite(Date.parse(value.merged_at))
  if (value.merged_at!==null && (!merged || value.state!=='closed')) throw new Error('Invalid GitHub merge state')
  return {...identity,state:merged?'merged':value.state==='closed'?'closed':value.draft?'draft':'open',base:branch(value.base?.ref),head:branch(value.head?.ref),checkedAt}
}

async function readGitHubBatch(refs:PullRequestRef[]):Promise<Map<number,unknown>> {
  const [owner,name]=refs[0].repository.split('/')
  const fields='url number state isDraft mergedAt baseRefName headRefName'
  const pulls=refs.map(ref=>`p${ref.number}:pullRequest(number:${ref.number}){${fields}}`).join(' ')
  const query=`query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${pulls}}}`
  const response=await readDeliveryGh(['api','graphql','-f',`query=${query}`,'-f',`owner=${owner}`,'-f',`name=${name}`]) as {data?:{repository?:Record<string,any>}}
  const rows=new Map<number,unknown>()
  for(const ref of refs) {
    const pr=response?.data?.repository?.['p'+ref.number]
    if(!pr || !['OPEN','CLOSED','MERGED'].includes(pr.state) || (pr.state==='MERGED')!==(pr.mergedAt!=null))continue
    rows.set(ref.number,{html_url:pr.url,number:pr.number,state:pr.state==='OPEN'?'open':'closed',draft:pr.isDraft,
      merged_at:pr.mergedAt,base:{ref:pr.baseRefName},head:{ref:pr.headRefName}})
  }
  return rows
}

/** Local bounded reads and read-only GitHub checks. Never starts a conversation or model. */
export class PullRequests {
  private files=new Map<string,{stamp:string;urls:string[]}>()
  private observed=new Map<string,string[]>()
  private cache=new Map<string,{at:number;value?:PullRequestStatus;unavailable:boolean}>()
  private pending=new Map<string,Promise<PullRequestStatus | undefined>>()
  private now:()=>number
  constructor(private deps:Deps) {this.now=deps.now ?? Date.now}

  observe(id:string,texts:string[]):void {
    const urls=pullRequestUrls([...(this.observed.get(id) ?? []),...texts].join('\n'))
    if (urls.length) boundedSet(this.observed,id,urls)
  }
  forget(id:string):void {this.observed.delete(id)}

  async get(id:string):Promise<PullRequestSnapshot> {
    const source=this.deps.source(id)
    if (!source) throw new Error('Conversation introuvable')
    const fileUrls=await Promise.all([...new Set(source.paths)].slice(-6).map(path=>this.fileUrls(path)))
    const urls=pullRequestUrls([...source.texts,...fileUrls.flat(),...(this.observed.get(id) ?? [])].join('\n')).reverse()
    const refs=urls.map(url=>pullRequestRef(url)!)
    const readBatch=this.deps.readBatch ?? (this.deps.read?undefined:readGitHubBatch)
    const loads=new Map<string,()=>Promise<unknown>>()
    if (readBatch) {
      const repositories=new Map<string,PullRequestRef[]>()
      for (const ref of refs) {
        const key=ref.url.toLowerCase(), known=this.cache.get(key)
        if (this.pending.has(key) || (known && ((known.value?.state==='merged' && !known.unavailable) || this.now()-known.at<TTL))) continue
        const repo=ref.repository.toLowerCase()
        if (!repositories.has(repo)) repositories.set(repo,[])
        repositories.get(repo)!.push(ref)
      }
      for (const group of repositories.values()) for (let offset=0;offset<group.length;offset+=40) {
        const page=group.slice(offset,offset+40), result=readBatch(page)
        for (const ref of page) loads.set(ref.url.toLowerCase(),async()=>(await result).get(ref.number))
      }
    }
    const values=await Promise.all(refs.map(ref=>{
      const key=ref.url.toLowerCase(), known=this.cache.get(key)
      if (known && !known.unavailable && known.value?.state==='merged') return Promise.resolve(known.value)
      return this.check(ref,loads.get(key))
    }))
    return {pullRequests:values.filter((value):value is PullRequestStatus=>!!value),unavailable:values.filter(value=>!value).length}
  }

  async groupStates(urls:readonly string[]) {
    const refs=new Map<string,PullRequestRef>()
    for(const url of urls){const ref=pullRequestRef(url);if(ref)refs.set(ref.url.toLowerCase(),ref)}
    const readBatch=this.deps.readBatch ?? (this.deps.read?undefined:readGitHubBatch)
    const loads=new Map<string,()=>Promise<unknown>>()
    if(readBatch) {
      const repositories=new Map<string,PullRequestRef[]>()
      for(const [key,ref] of refs) {
        const known=this.cache.get(key)
        if(this.pending.has(key) || known && (known.value?.state==='merged' || this.now()-known.at<TTL))continue
        const repo=ref.repository.toLowerCase()
        if(!repositories.has(repo))repositories.set(repo,[])
        repositories.get(repo)!.push(ref)
      }
      for(const group of repositories.values())for(let offset=0;offset<group.length;offset+=40) {
        const page=group.slice(offset,offset+40),result=readBatch(page)
        for(const ref of page)loads.set(ref.url.toLowerCase(),async()=>(await result).get(ref.number))
      }
    }
    return Promise.all([...refs.values()].map(async ref=>{
      const known=this.cache.get(ref.url.toLowerCase())?.value
      const status=known?.state==='merged'?known:await this.check(ref,loads.get(ref.url.toLowerCase()))
      return status ?? ref
    }))
  }

  private async fileUrls(path:string):Promise<string[]> {
    try {
      const st=await stat(path)
      if (!st.isFile()) return []
      const stamp=`${st.size}:${st.mtimeMs}:${st.ctimeMs}`
      const known=this.files.get(path)
      if (known?.stamp===stamp) return known.urls
      const file=await open(path,'r')
      const texts:string[]=[]
      try {
        const head=Math.min(st.size,HEAD_BYTES)
        const ranges=[[0,head],...(st.size>head?[[Math.max(head,st.size-TAIL_BYTES),Math.min(st.size-head,TAIL_BYTES)]]:[])]
        for (const [start,length] of ranges) {
          const buffer=Buffer.alloc(length)
          const {bytesRead}=await file.read(buffer,0,length,start)
          for (const line of completeLines(buffer.subarray(0,bytesRead).toString('utf8'),start===0 || start===head,start+bytesRead>=st.size)) {
            try {texts.push(...transcriptReferenceTexts(JSON.parse(line)))} catch { /* Partial native writes are retried after the next stat change. */ }
          }
        }
      } finally {await file.close()}
      const urls=pullRequestUrls(texts.join('\n'))
      boundedSet(this.files,path,{stamp,urls})
      return urls
    } catch {return []}
  }

  private check(ref:PullRequestRef,load? :()=>Promise<unknown>):Promise<PullRequestStatus | undefined> {
    const key=ref.url.toLowerCase(), known=this.cache.get(key)
    if (known && this.now()-known.at<TTL) return Promise.resolve(known.value ? {...known.value,...(known.unavailable?{stale:true}:{})} : undefined)
    const existing=this.pending.get(key)
    if (existing) return existing
    const fetched=(load?load():(this.deps.read ?? (({repository,number})=>readDeliveryGh(['api','--hostname','github.com',`repos/${repository}/pulls/${number}`],12_000)))(ref)).then(raw=>verifiedPullRequest(ref,raw,this.now()))
    const request=fetched.then(value=>{
      boundedSet(this.cache,key,{at:this.now(),value,unavailable:false})
      return value
    }).catch(()=>{
      const previous=known?.value
      boundedSet(this.cache,key,{at:this.now(),value:previous,unavailable:true})
      return previous ? {...previous,stale:true} : undefined
    }).finally(()=>this.pending.delete(key))
    this.pending.set(key,request)
    return request
  }
}
