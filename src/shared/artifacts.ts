export const ARTIFACTS_SESSION_ID='apex-artifacts'
export const ARTIFACT_DESTINATIONS={code:'https://claude.ai/code/artifacts',all:'https://claude.ai/artifacts',new:'https://claude.ai/new'} as const
export type ArtifactNavigation={target:keyof typeof ARTIFACT_DESTINATIONS} | {target:'artifact';url:string}

/** Official artifact identities only. Never treat an arbitrary URL as a managed artifact. */
export function officialArtifactUrl(value:unknown):string | undefined {
  if(typeof value!=='string' || value.length>4096 || /[\u0000-\u001f\u007f]/.test(value)) return undefined
  try {
    const url=new URL(value)
    if(url.protocol!=='https:' || url.username || url.password || url.port) return undefined
    const valid=url.hostname==='claude.ai'
      ? /^\/(?:code\/artifact|public\/artifacts|artifacts)\/[a-zA-Z0-9_-]{6,180}\/?$/.test(url.pathname)
      : url.hostname==='claude.site' && /^\/artifacts\/[a-zA-Z0-9_-]{6,180}\/?$/.test(url.pathname)
    return valid?`${url.origin}${url.pathname.replace(/\/$/,'')}`:undefined
  } catch {return undefined}
}
export function artifactDestination(input:unknown):string {
  if(!input || typeof input!=='object' || Array.isArray(input)) throw new Error('Destination Artifacts invalide.')
  const request=input as ArtifactNavigation
  if(request.target==='artifact') {
    const url=officialArtifactUrl(request.url)
    if(!url) throw new Error('Utilise un lien d’artifact officiel Claude.')
    return url
  }
  if(Object.hasOwn(ARTIFACT_DESTINATIONS,request.target)) return ARTIFACT_DESTINATIONS[request.target as keyof typeof ARTIFACT_DESTINATIONS]
  throw new Error('Destination Artifacts invalide.')
}
export function artifactBrief(value:unknown):string {
  if(typeof value!=='string' || !value.trim() || value.length>20000) throw new Error('Brief d’artifact invalide.')
  return `Create an artifact from this brief. Use an appropriate interactive page, document, presentation or design format. Keep it private until I explicitly change its sharing settings.\n\nBrief:\n${value.trim()}`
}
