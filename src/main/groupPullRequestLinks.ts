import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pullRequestRef } from '../shared/pullRequests'

/** Keep verified conversation-to-PR identities when a merged worktree is retired. */
export class GroupPullRequestLinks {
  private links = new Map<string,string[]>()
  private excluded = new Map<string,string[]>()
  private path: string
  constructor(dir:string) {
    this.path=join(dir,'group-pull-requests.json')
    if(!existsSync(this.path)) return
    try {
      const saved=JSON.parse(readFileSync(this.path,'utf8'))
      if(saved?.version!==1)return
      for(const [map,source] of [[this.links,saved.links],[this.excluded,saved.excluded]] as const) {
        for(const [id,urls] of Object.entries(source ?? {})) {
          if(Array.isArray(urls)) map.set(id,[...new Set(urls.flatMap(url=>typeof url==='string' && pullRequestRef(url)?[url.toLowerCase()]:[]))])
        }
      }
    } catch { /* An optional cache must not prevent Apex from starting. */ }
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
      writeFileSync(this.path+'.tmp',JSON.stringify({version:1,links:Object.fromEntries(this.links),excluded:Object.fromEntries(this.excluded)}),{mode:0o600})
      renameSync(this.path+'.tmp',this.path)
    } catch { /* Keep the verified link in memory when the optional index cannot be written. */ }
  }
}
