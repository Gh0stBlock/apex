import {execFile} from 'node:child_process'
import {stat,realpath} from 'node:fs/promises'
import {dirname,join,isAbsolute,resolve} from 'node:path'
import {childEnv} from './env'
import {deliveryRepository,deliverySha,type DeliveryHistory,type DeliveryLocal,type DeliveryRepository} from '../shared/delivery'

export interface DeliverySource {id:string;title:string;cwd:string;at:number;working?:boolean}
export type DeliveryGit=(cwd:string,args:string[])=>Promise<string>
class Gate {
  private active=0;private waiting:(()=>void)[]=[]
  async run<T>(task:()=>Promise<T>):Promise<T> {
    if(this.active>=3)await new Promise<void>(resolve=>this.waiting.push(resolve));else this.active++
    try{return await task()}finally{const next=this.waiting.shift();if(next)next();else this.active--}
  }
}
const gate=new Gate()
const githubGate=new Gate()
/**
 * The only way Apex reads a folder with git: nothing the folder's own settings name may run (hooks, monitor, pager,
 * signature check, filters, fetch of a missing object), in the folder or in its submodules.
 */
export async function readDeliveryGit(cwd:string,args:string[],timeout=12000):Promise<string> {
  const checkout=args[0]==='worktree' && args[1]==='add',status=args[0]==='status'
  const git=(args:string[])=>new Promise<string>((resolve,reject)=>execFile('/usr/bin/git',['--no-pager','-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null','-c','core.attributesFile=/dev/null','-c','diff.external=','-c','log.showSignature=false','-C',cwd,...args],{env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:process.env.HOME,LC_ALL:'C',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',...(checkout?{}:{GIT_NO_LAZY_FETCH:'1'})},timeout,maxBuffer:4*1024*1024},(error,stdout)=>error?reject(Error('Lecture Git locale indisponible',{cause:error})):resolve(stdout)))
  return gate.run(async()=>{
    // These two run clean, smudge or process filters: refuse those a repository defines for itself.
    if((status || checkout) && repositoryFilters(await git(['config','--show-scope','--get-regexp','^filter\\.']).catch(error=>{if(error.cause?.code===1)return '';throw error})))throw Error('This repository names its own Git filter program. Apex does not run it.')
    return git(status?['status','--ignore-submodules=dirty',...args.slice(1)]:args)
  })
}
/** The only way Apex runs `gh`: on github.com, without a prompt, a terminal or a trace of the token. */
export async function runGh(args:string[],timeout=25000):Promise<string> {
  const env=await childEnv(null);env.GH_PROMPT_DISABLED='1';env.GIT_TERMINAL_PROMPT='0';env.GH_HOST='github.com';delete env.GH_DEBUG;delete env.GH_FORCE_TTY
  return new Promise((resolve,reject)=>execFile('gh',args,{env,timeout,maxBuffer:8*1024*1024},(error,stdout)=>error?reject(Error('Lecture GitHub indisponible')):resolve(stdout)))
}
export async function readDeliveryGh(args:string[],timeout?:number):Promise<unknown> {
  return githubGate.run(async()=>{
    const stdout=await runGh(args,timeout)
    try{return JSON.parse(stdout)}catch{throw Error('Réponse GitHub non confirmée')}
  })
}
export function deliveryWorktrees(text:string):{path:string;head:string;branch:string}[] {
  const result:{path:string;head:string;branch:string}[]=[]
  for(const block of text.split(/\n\n/)) {
    const lines=block.split('\n'),path=lines.find(line=>line.startsWith('worktree '))?.slice(9),head=lines.find(line=>line.startsWith('HEAD '))?.slice(5),branch=lines.find(line=>line.startsWith('branch refs/heads/'))?.slice(18)
    if(path && isAbsolute(path) && head && deliverySha(head))result.push({path,head,branch:branch || 'HEAD'})
  }
  return result
}
/** True when a repository's own (local or worktree) config declares a filter driver, which git status could run. */
export function repositoryFilters(text:string):boolean {
  return typeof text==='string' && text.split('\n').some(line=>/^(?:local|worktree|command)\s+filter\./i.test(line))
}
export function deliveryDirty(text:string):{changed:number;untracked:number} {
  const entries=text.split('\0');let changed=0,untracked=0
  for(let i=0;i<entries.length;i++)if(entries[i]) {
    if(entries[i].startsWith('??'))untracked++;else changed++
    if(/[RC]/.test(entries[i].slice(0,2)))i++
  }
  return {changed,untracked}
}
export class DeliveryGitCatalog {
  private cached?:{at:number;repos:DeliveryRepository[];partial:boolean}
  private request?:Promise<{repos:DeliveryRepository[];partial:boolean}>
  constructor(private sources:()=>DeliverySource[],private git:DeliveryGit=readDeliveryGit,private now:()=>number=Date.now) {}
  repositories(force=false):Promise<{repos:DeliveryRepository[];partial:boolean}> {
    if(this.request)return this.request
    if(!force && this.cached && this.now()-this.cached.at<300000)return Promise.resolve(this.cached)
    const task=this.discover().finally(()=>{if(this.request===task)this.request=undefined});this.request=task;return task
  }
  private async discover() {
    const candidates=[...new Set(this.sources().slice().sort((a,b)=>b.at-a.at).map(source=>source.cwd))],roots=new Set<string>(),seen=new Map<string,string|undefined>(),repos=new Map<string,DeliveryRepository>()
    for(const cwd of candidates.slice(0,200)) {
      if(!isAbsolute(cwd))continue
      let directory:string;try{directory=await realpath(cwd)}catch{continue}
      const visited:string[]=[];let root:string|undefined
      for(let depth=0;depth<12;depth++) {
        if(seen.has(directory)){root=seen.get(directory);break}
        visited.push(directory)
        try{const entry=await stat(join(directory,'.git'));if(entry.isDirectory() || entry.isFile()){root=directory;break}}catch { /* Continue to the containing repository. */ }
        const parent=dirname(directory);if(parent===directory)break;directory=parent
      }
      for(const path of visited)seen.set(path,root)
      if(!root || roots.has(root))continue;roots.add(root)
      try {
        const id=deliveryRepository(await this.git(root,['remote','get-url','origin']));if(!id)continue
        const key=id.toLowerCase(),known=repos.get(key)
        if(known){if(known.roots.length<12)known.roots.push(root)}else repos.set(key,{id,name:id.split('/')[1],roots:[root]})
      }catch { /* A Git directory without an accessible GitHub origin is not a monitored repository. */ }
    }
    const result={repos:[...repos.values()],partial:candidates.length>200};this.cached={...result,at:this.now()};return result
  }
  async locals(repository:DeliveryRepository):Promise<{items:DeliveryLocal[];partial:boolean;unavailable:number}> {
    const worktrees=new Map<string,ReturnType<typeof deliveryWorktrees>[number]&{shared:string}>(),common=new Set<string>();let unavailable=0
    for(const root of repository.roots)try {
      const shared=resolve(root,(await this.git(root,['rev-parse','--git-common-dir'])).trim())
      if(common.has(shared))continue;common.add(shared)
      for(const worktree of deliveryWorktrees(await this.git(root,['worktree','list','--porcelain'])))worktrees.set(worktree.path,{...worktree,shared})
    }catch{unavailable++}
    const sources=this.sources(),recency=new Map(sources.map(source=>[source.cwd,source.at]))
    const selected=[...worktrees.values()].sort((a,b)=>(recency.get(b.path) ?? 0)-(recency.get(a.path) ?? 0)).slice(0,200),items:DeliveryLocal[]=[]
    let cursor=0
    const worker=async()=>{while(cursor<selected.length){const {shared,...tree}=selected[cursor++];try {
      // A listed path must really be a worktree of this repository, never another repo it points to.
      if(resolve(tree.path,(await this.git(tree.path,['rev-parse','--git-common-dir'])).trim())!==shared)throw Error('Foreign worktree')
      const [status,ahead,date]=await Promise.all([this.git(tree.path,['status','--porcelain=v1','-z','--untracked-files=normal']),this.git(tree.path,['rev-list','--left-right','--count','HEAD...@{upstream}']).catch(()=>''),this.git(tree.path,['show','-s','--format=%ct','HEAD'])])
      const dirty=deliveryDirty(status),count=/^\s*(\d+)\s+\d+\s*$/.exec(ahead)
      items.push({...tree,...dirty,ahead:count?Number(count[1]):undefined,at:Math.max(Number(date.trim())*1000 || 0,recency.get(tree.path) ?? 0)})
    }catch{unavailable++}}}
    await Promise.all([worker(),worker(),worker()])
    return {items,partial:worktrees.size>200,unavailable}
  }
  async history(repository:DeliveryRepository,sha:string):Promise<DeliveryHistory|undefined> {
    if(!deliverySha(sha))return undefined
    for(const root of repository.roots)try {
      const commits=(await this.git(root,['rev-list','--max-count=3001',sha])).trim().split('\n').filter(deliverySha)
      if(commits.length)return {sha,commits:commits.slice(0,3000),complete:commits.length<=3000}
    }catch { /* A stale clone is not negative ancestry evidence. */ }
    return undefined
  }
}
