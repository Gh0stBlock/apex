import {readFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {expect,it} from 'vitest'
import {automaticCategory} from '../src/shared/categories'
import {coordinationLinks} from '../src/shared/coordination'

// APEX_INSPECT_TITLE: case-insensitive regex of the conversation titles to inspect (accents ignored).
it.skipIf(process.env.APEX_INSPECT_CLASSIFICATION!=='1' || !process.env.APEX_INSPECT_TITLE)('inspects only the named conversations metadata and PR origins without modifying live state',()=>{
  const dir=join(process.env.HOME!,'Library/Application Support/Apex'),state=JSON.parse(readFileSync(join(dir,'state.json'),'utf8'))
  const index=JSON.parse(readFileSync(join(dir,'transcript-index.json'),'utf8'))
  const needle=(value:unknown)=>typeof value==='string' && new RegExp(process.env.APEX_INSPECT_TITLE!,'i').test(value.normalize('NFD').replace(/[\u0300-\u036f]/g,''))
  const native=new Map<string,any>((Array.isArray(index)?index:[]).map(row=>[row.id,row]))
  const selected=new Map<string,any>()
  for(const [id,rec] of Object.entries(state.sessions) as [string,any][]) {
    const n=native.get(rec.claudeSessionId ?? id),title=rec.title ?? n?.customTitle ?? rec.autoTitle ?? n?.aiTitle
    if(!needle(title))continue
    selected.set(id,{id,title,cwd:rec.cwd ?? n?.cwd,categoryOverride:rec.categoryOverride,coordinatorId:rec.coordinatorId,projectId:rec.projectId,nativeId:rec.claudeSessionId ?? id,createdAt:rec.createdAt,lastActivityAt:rec.lastActivityAt,coordinatedPullRequests:rec.coordinatedPullRequests,coordinatorDetached:rec.coordinatorDetached,coordinatorDismissed:rec.coordinatorDismissed})
  }
  for(const [id,n] of native)if(!selected.has(id) && (needle(n.customTitle)||needle(n.aiTitle)))selected.set(id,{id,title:n.customTitle ?? n.aiTitle,cwd:n.cwd,nativeId:id})
  let origins:any[]=[];const file=join(dir,'pull-request-origins.json');if(existsSync(file))origins=JSON.parse(readFileSync(file,'utf8')).origins ?? []
  const records=Object.entries(state.sessions).filter(([,r]:[string,any])=>!r.deleted).map(([id,r]:[string,any])=>({id,pullRequests:r.coordinatedPullRequests,declaredAt:r.coordinatedAt,coordinatorId:r.coordinatorId,dismissed:r.coordinatorDismissed,detached:r.coordinatorDetached}))
  const owners=new Map<string,string>(origins.map(row=>[row[0].toLowerCase(),row[1]])),resolve=new Map<string,string>()
  for(const [id,r] of Object.entries(state.sessions) as [string,any][]) {resolve.set(id,id);if(r.claudeSessionId)resolve.set(r.claudeSessionId,id);if(r.threadId)resolve.set(r.threadId,id);for(const segment of r.nativeSegments ?? [])resolve.set(segment.nativeId,id)}
  const links=coordinationLinks(records,url=>{const owner=owners.get(url.toLowerCase());return typeof owner==='string'?resolve.get(owner) ?? owner:undefined})
  const result=[...selected.values()].slice(0,12).map(row=>{const parent=links.get(row.id),rec=parent?state.sessions[parent]:undefined;return {...row,derivedParent:parent,parentTitle:rec?.title ?? rec?.autoTitle,parentCategoryOverride:rec?.categoryOverride,automaticCategory:row.cwd?automaticCategory({cwd:row.cwd,title:row.title}):undefined,createdPullRequests:origins.filter(origin=>origin[1]===row.id || origin[1]===row.nativeId).map(origin=>origin[0])}})
  expect(result.length).toBeGreaterThan(0)
  console.log(JSON.stringify({readOnly:true,conversations:result},null,2))
})
