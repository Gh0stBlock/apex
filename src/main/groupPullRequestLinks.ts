import { join } from 'node:path'
import { pullRequestRef } from '../shared/pullRequests'
import { readJsonFile, writeJsonAtomic } from './atomicFile'

/** Keep verified conversation-to-PR identities when a merged worktree is retired. */
export class GroupPullRequestLinks {
  private links = new Map<string,string[]>()
  private excluded = new Map<string,string[]>()
  private path: string
  constructor(dir:string) {
    this.path=join(dir,'group-pull-requests.json')
    const saved=readJsonFile(this.path) as {version?:unknown;links?:Record<string,unknown>;excluded?:Record<string,unknown>}|undefined
    if(saved?.version!==1)return
    for(const [map,source] of [[this.links,saved.links],[this.excluded,saved.excluded]] as const) {
      for(const [id,urls] of Object.entries(source ?? {})) {
        if(Array.isArray(urls)) map.set(id,[...new Set(urls.flatMap(url=>typeof url==='string' && pullRequestRef(url)?[url.toLowerCase()]:[]))])
      }
    }
  }
  get(id:string):readonly string[] {return this.links.get(id) ?? []}
  excludedFrom(id:string):readonly string[] {return this.excluded.get(id) ?? []}
  remember(id:string,url:string):void {
    const ref=pullRequestRef(url)
    if(!ref)return
    const key=ref.url.toLowerCase(),old=this.get(id)
    if(old.includes(key))return
    this.links.set(id,[...old,key])
    try {
      writeJsonAtomic(this.path,{version:1,links:Object.fromEntries(this.links),excluded:Object.fromEntries(this.excluded)})
    } catch { /* Keep the verified link in memory when the optional index cannot be written. */ }
  }
}
