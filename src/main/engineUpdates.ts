// Keeps the official Claude engine current, so new models (Fable 5.2, Sonnet 5.5...) appear on their own.
// Fourteen-day rule: only a release published at least 14 days ago is installed, never `latest` the day it
// ships. Its npm publication, manifest build date and the bucket's own upload dates of the manifest and the
// binary must all be that old, measured on the registry's clock when the Mac's runs ahead. The binary must
// then match the checksum and size of its manifest.

import {compareVersions,type RuntimeArtifact} from '../shared/managedRuntimes'

export const ENGINE_MIN_AGE_MS=14*86400000
const REGISTRY='https://registry.npmjs.org/@anthropic-ai/claude-code'
const RELEASES='https://downloads.claude.ai/claude-code-releases'

/** The release does not exist: skip it. Any other failure stops the check until the next one, so a
 *  passing network error never makes Apex settle for an older engine. */
class MissingRelease extends Error {}
async function readJson(fetcher:typeof fetch,url:string,maxBytes:number,missingForbidden=true):Promise<{body:any;headers:Headers}> {
  const response=await fetcher(url,{redirect:'error',headers:{accept:'application/json'},signal:AbortSignal.timeout(60_000)})
  if(!response.ok || !response.body){await response.body?.cancel();throw response.status===404 || (missingForbidden && response.status===403)?new MissingRelease(`HTTP ${response.status}`):Error(`HTTP ${response.status}`)}
  const reader=response.body.getReader(),chunks:Uint8Array[]=[]
  let size=0
  while(true){const chunk=await reader.read();if(chunk.done)break;size+=chunk.value.byteLength;if(size>maxBytes){await reader.cancel();throw Error('Réponse trop volumineuse.')}chunks.push(chunk.value)}
  return {body:JSON.parse(Buffer.concat(chunks).toString('utf8')),headers:response.headers}
}
/** When the bucket last wrote this object: a binary replaced under an old version number is new again. */
async function uploadedAt(fetcher:typeof fetch,url:string):Promise<{at:number;bytes:number}> {
  // The bucket may redirect; follow it only to the hosts the download itself accepts.
  for(let redirects=0;redirects<4;redirects++) {
    const response=await fetcher(url,{method:'HEAD',redirect:'manual',signal:AbortSignal.timeout(60_000)})
    await response.body?.cancel()
    const location=response.headers.get('location')
    if([301,302,303,307,308].includes(response.status) && location) {
      const next=new URL(location,url)
      if(next.protocol!=='https:' || !['downloads.claude.ai','storage.googleapis.com'].includes(next.hostname))throw Error('Redirection du moteur refusée.')
      url=next.href;continue
    }
    if(!response.ok)throw response.status===404 || response.status===403?new MissingRelease(`HTTP ${response.status}`):Error(`HTTP ${response.status}`)
    return {at:Date.parse(response.headers.get('last-modified') ?? ''),bytes:Number(response.headers.get('content-length'))}
  }
  throw Error('Trop de redirections.')
}
const skipMissing=(error:unknown):undefined=>{if(error instanceof MissingRelease)return undefined;throw error}

/**
 * The newest official release at least fourteen days old, by both its npm publication and its build date.
 * Unpublished or deprecated versions are skipped; so is a release without a binary for this Mac.
 */
export async function eligibleClaudeRelease(options:{fetch?:typeof fetch;now?:number;arch?:string}={}):Promise<RuntimeArtifact|undefined> {
  const fetcher=options.fetch ?? fetch,arch=options.arch ?? process.arch
  if(arch!=='arm64' && arch!=='x64')return undefined
  const {body:registry,headers}=await readJson(fetcher,REGISTRY,32*1024*1024),served=Date.parse(headers.get('date') ?? '')
  const now=Math.min(options.now ?? Date.now(),Number.isFinite(served)?served:Infinity),cutoff=now-ENGINE_MIN_AGE_MS
  const latest=typeof registry?.['dist-tags']?.latest==='string'?registry['dist-tags'].latest:undefined
  const times:Record<string,unknown>=registry?.time && typeof registry.time==='object'?registry.time:{}
  const candidates=Object.entries(times)
    .filter((entry):entry is [string,string]=>/^\d+\.\d+\.\d+$/.test(entry[0]) && typeof entry[1]==='string' && Date.parse(entry[1])<=cutoff)
    // A release withdrawn by moving `latest` back, unpublished (no version entry) or deprecated is skipped.
    .filter(([version])=>registry.versions?.[version] && !registry.versions[version].deprecated && (!latest || compareVersions(version,latest)<=0))
    .sort((a,b)=>compareVersions(b[0],a[0])).slice(0,8)
  for(const [version,published] of candidates) {
    const url=`${RELEASES}/${version}/darwin-${arch}/claude`
    const release=await readJson(fetcher,`${RELEASES}/${version}/manifest.json`,1024*1024).catch(skipMissing)
    const manifest=release?.body,platform=manifest?.platforms?.[`darwin-${arch}`],built=Date.parse(String(manifest?.buildDate ?? ''))
    if(manifest?.version!==version || !(built<=cutoff) || !(Date.parse(release!.headers.get('last-modified') ?? '')<=cutoff) || platform?.binary!=='claude' || typeof platform.checksum!=='string' || !/^[0-9a-f]{64}$/.test(platform.checksum) || !Number.isSafeInteger(platform.size) || platform.size<=0 || platform.size>1024*1024*1024)continue
    const binary=await uploadedAt(fetcher,url).catch(skipMissing)
    if(!binary || !(binary.at<=cutoff) || binary.bytes!==platform.size)continue
    return {version,publishedAt:new Date(Math.max(Date.parse(published),built,binary.at)).toISOString(),url,sha256:platform.checksum,bytes:platform.size}
  }
  return undefined
}

/** Codex owns model discovery and authentication. Keep its official engine current as well, without
 *  installing a fresh package or trusting a replaced release asset under an old version number. */
export async function eligibleCodexRelease(options:{fetch?:typeof fetch;now?:number;arch?:string}={}):Promise<RuntimeArtifact|undefined> {
  const fetcher=options.fetch ?? fetch,arch=options.arch ?? process.arch
  if(arch!=='arm64' && arch!=='x64')return undefined
  const {body:registry,headers}=await readJson(fetcher,'https://registry.npmjs.org/@openai%2Fcodex',32*1024*1024)
  const served=Date.parse(headers.get('date') ?? ''),now=Math.min(options.now ?? Date.now(),Number.isFinite(served)?served:Infinity),cutoff=now-ENGINE_MIN_AGE_MS
  const latest=registry?.['dist-tags']?.latest
  const candidates=Object.entries(registry?.time ?? {})
    .filter((entry):entry is [string,string]=>/^\d+\.\d+\.\d+$/.test(entry[0]) && typeof entry[1]==='string' && Date.parse(entry[1])<=cutoff && registry.versions?.[entry[0]] && !registry.versions[entry[0]].deprecated && (typeof latest!=='string' || compareVersions(entry[0],latest)<=0))
    .sort((a,b)=>compareVersions(b[0],a[0])).slice(0,8)
  const triple=`${arch==='arm64'?'aarch64':'x86_64'}-apple-darwin`,member=`codex-${triple}`,name=`${member}.tar.gz`
  const companionMember=`codex-code-mode-host-${triple}`,companionName=`${companionMember}.tar.gz`
  for(const [version,published] of candidates) {
    const release=await readJson(fetcher,`https://api.github.com/repos/openai/codex/releases/tags/rust-v${version}`,4*1024*1024,false).catch(skipMissing)
    const body=release?.body,assets=Array.isArray(body?.assets)?body.assets:[],asset=assets.find((row:any)=>row.name===name)
    const dates=[published,body?.published_at,asset?.created_at,asset?.updated_at].map(value=>Date.parse(String(value)))
    const url=`https://github.com/openai/codex/releases/download/rust-v${version}/${name}`
    if(body?.tag_name!==`rust-v${version}` || body.draft!==false || body.prerelease!==false || !dates.every(at=>at<=cutoff) || asset?.browser_download_url!==url || !/^sha256:[a-f0-9]{64}$/.test(asset?.digest ?? '') || !Number.isSafeInteger(asset?.size) || asset.size<=0 || asset.size>1024*1024*1024)continue
    const companionAsset=assets.find((row:any)=>row.name===companionName)
    let companions:RuntimeArtifact['companions']
    if(companionAsset) {
      const companionUrl=`https://github.com/openai/codex/releases/download/rust-v${version}/${companionName}`
      const companionDates=[companionAsset.created_at,companionAsset.updated_at].map(value=>Date.parse(String(value)))
      if(!companionDates.every(at=>at<=cutoff) || companionAsset.browser_download_url!==companionUrl || !/^sha256:[a-f0-9]{64}$/.test(companionAsset.digest ?? '') || !Number.isSafeInteger(companionAsset.size) || companionAsset.size<=0 || companionAsset.size>1024*1024*1024)continue
      dates.push(...companionDates)
      companions=[{name:'codex-code-mode-host',url:companionUrl,sha256:companionAsset.digest.slice(7),bytes:companionAsset.size,member:companionMember}]
    }
    return {version,publishedAt:new Date(Math.max(...dates)).toISOString(),url,sha256:asset.digest.slice(7),bytes:asset.size,member,...(companions?{companions}:{})}
  }
  return undefined
}

type EngineUpdateResult=
  | {status:'installed';version:string;previous:string}
  | {status:'current';version:string}
  | {status:'none'|'unsupported'}
  | {status:'error';error:string}

interface Deps {
  /** Downloads and verifies one official artifact into Apex's private engine folder; resolves to its path. */
  install:(artifact:RuntimeArtifact)=>Promise<string>
  /** Version of the engine conversations use now, or null when there is none or it cannot be read. */
  currentVersion:()=>Promise<string|null>
  /** Called once a newer engine is ready: rediscover the binary, reread each account's models, tidy up. */
  installed:(version:string,previous:string)=>void
  /** Optional check when currentVersion === release.version to install missing companion binaries. */
  needsRepair?:(artifact:RuntimeArtifact)=>Promise<boolean>|boolean
  fetch?:typeof fetch
  now?:()=>number
  arch?:string
  platform?:string
}

class EngineUpdates {
  private running?:Promise<EngineUpdateResult>
  last?:EngineUpdateResult&{checkedAt:number}
  constructor(private deps:Deps,private release:typeof eligibleClaudeRelease){}
  /** One check at a time; a failed check only waits for the next one. */
  check():Promise<EngineUpdateResult> {
    if(!this.running)this.running=this.run().catch(error=>({status:'error' as const,error:(error as Error).message})).then(result=>{this.last={...result,checkedAt:(this.deps.now ?? Date.now)()};return result}).finally(()=>{this.running=undefined})
    return this.running
  }
  private async run():Promise<EngineUpdateResult> {
    const arch=this.deps.arch ?? process.arch
    if((this.deps.platform ?? process.platform)!=='darwin' || (arch!=='arm64' && arch!=='x64'))return {status:'unsupported'}
    const release=await this.release({fetch:this.deps.fetch,now:(this.deps.now ?? Date.now)(),arch})
    if(!release)return {status:'none'}
    // No readable engine: setup prepares one (or one is being prepared). Never compete with it.
    const current=await this.deps.currentVersion()
    if(!current)return {status:'none'}
    const cmp=compareVersions(release.version,current)
    if(cmp<0 || (cmp===0 && !(await this.deps.needsRepair?.(release))))return {status:'current',version:current}
    const path=await this.deps.install(release)
    if(!path.split('/').includes(release.version))throw Error('Le moteur préparé ne correspond pas à la version attendue.')
    this.deps.installed(release.version,current)
    return {status:'installed',version:release.version,previous:current}
  }
}

export class ClaudeEngineUpdates extends EngineUpdates {
  constructor(deps:Deps){super(deps,eligibleClaudeRelease)}
}
export class CodexEngineUpdates extends EngineUpdates {
  constructor(deps:Deps){super(deps,eligibleCodexRelease)}
}
