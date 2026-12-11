import {artifactBrief,artifactDestination,officialArtifactUrl,type ArtifactNavigation} from '../shared/artifacts'
import type {BrowserState} from '../shared/types'

interface Dependencies {navigate:(url:string)=>Promise<BrowserState>;currentUrl:()=>string | undefined;copy:(value:string)=>void}
/** User-driven official web workspace. No provider credentials or invented audience state. */
export class OfficialArtifacts {
  constructor(private deps:Dependencies) {}
  navigate(input:ArtifactNavigation):Promise<BrowserState> {return this.deps.navigate(artifactDestination(input))}
  async prepare(brief:unknown):Promise<void> {
    const text=artifactBrief(brief)
    this.deps.copy(text)
    await this.navigate({target:'new'})
  }
  copyLink():void {
    const url=officialArtifactUrl(this.deps.currentUrl())
    if(!url) throw new Error('Ouvre d’abord un artifact pour copier son lien.')
    this.deps.copy(url)
  }
}
