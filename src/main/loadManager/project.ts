import {basename,dirname,resolve} from 'node:path'
import type {LoadSettings} from '../../shared/loadManager'
import {readDeliveryGit} from '../deliveryGit'

export interface LoadProject {
  /** Main folder of the repository: every worktree gives the same one. */
  folder:string
  origin:string|null
  name:string
}
type Git=(cwd:string,args:string[])=>Promise<string|null>
const git:Git=(cwd,args)=>readDeliveryGit(cwd,args,4000).then(text=>text.trim() || null,()=>null)
/** Top folder of the worktree, null outside a repository. */
export const loadRoot=(cwd:string):Promise<string|null>=>git(cwd,['rev-parse','--show-toplevel'])

/** An address without its user, password or query: it is stored and shown. */
function cleanOrigin(value:string|null):string|null {
  if(!value)return null
  return value.replace(/^([a-z][\w+.-]*:\/\/)[^/@]*@/i,'$1').replace(/[?#].*$/,'').replace(/\.git$/,'').slice(0,300)
}
/** The repository itself names `top` as one of its folders. A folder can point its `.git` at any repository of this Mac. */
async function ownFolder(common:string,top:string,run:Git):Promise<boolean> {
  if((await run(common,['worktree','list','--porcelain']))?.split('\n').includes(`worktree ${top}`))return true
  const submodule=await run(common,['config','--get','core.worktree'])
  return !!submodule && resolve(common,submodule)===top
}
/**
 * Null outside a git repository: such a folder never leaves this Mac in this version. Null too when the folder only
 * claims to belong to a repository: it would leave with the permission given to that one.
 */
export async function loadProject(cwd:string,run:Git=git):Promise<LoadProject|null> {
  const [inside,common,top,...more]=(await run(cwd,['rev-parse','--path-format=absolute','--is-inside-work-tree','--git-common-dir','--show-toplevel']))?.split('\n') ?? []
  if(inside!=='true' || !common || !top || more.length)return null
  const folder=basename(common)==='.git'?dirname(common):common
  if(top!==folder && !await ownFolder(common,top,run))return null
  return {folder,origin:cleanOrigin(await run(cwd,['config','--get','remote.origin.url'])),name:basename(folder)}
}
/** The same folder with another origin is another project: it asks again. */
export function projectAllowed(project:LoadProject|null,settings:LoadSettings|undefined):boolean {
  return !!project && !!settings?.allowedProjects?.some(item=>item.folder===project.folder && item.origin===project.origin)
}
