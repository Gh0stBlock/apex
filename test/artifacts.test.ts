import {describe,expect,it,vi} from 'vitest'
import {OfficialArtifacts} from '../src/main/artifacts'
import {ARTIFACT_DESTINATIONS,artifactBrief,artifactDestination,officialArtifactUrl} from '../src/shared/artifacts'

const url='https://claude.ai/code/artifact/12345678-abcd-1234-abcd-123456789abc'
function setup() {
  let current:string | undefined
  const navigate=vi.fn(async(_url:string)=>({tabs:[],activeTabId:null})),copy=vi.fn()
  const artifacts=new OfficialArtifacts({navigate,copy,currentUrl:()=>current})
  return {artifacts,navigate,copy,setCurrent:(value:string)=>{current=value}}
}
describe('Official Claude Artifacts workspace',()=>{
  it('uses fixed official galleries/new-chat destinations and rejects arbitrary or prototype targets',()=>{
    expect(artifactDestination({target:'code'})).toBe('https://claude.ai/code/artifacts')
    expect(artifactDestination({target:'all'})).toBe('https://claude.ai/artifacts')
    expect(artifactDestination({target:'new'})).toBe('https://claude.ai/new')
    expect(artifactDestination({target:'artifact',url})).toBe(url)
    for(const input of [null,[],{},'code',{target:'__proto__'},{target:'constructor'},{target:'https://elsewhere.test'}]) expect(()=>artifactDestination(input)).toThrow()
  })
  it('accepts canonical official artifact identities without retaining query/auth fragments',()=>{
    expect(officialArtifactUrl(url+'/?version=2#share')).toBe(url)
    expect(officialArtifactUrl('https://claude.ai/artifacts/12345678-1234')).toBe('https://claude.ai/artifacts/12345678-1234')
    expect(officialArtifactUrl('https://claude.ai/public/artifacts/12345678-1234')).toBe('https://claude.ai/public/artifacts/12345678-1234')
    expect(officialArtifactUrl('https://claude.site/artifacts/12345678-1234')).toBe('https://claude.site/artifacts/12345678-1234')
    for(const value of ['http://claude.ai/code/artifact/123456','https://claude.ai.evil.test/code/artifact/123456','https://user@claude.ai/code/artifact/123456','https://claude.ai:444/code/artifact/123456','https://claude.ai/login?code=example','file:///Users/alex/private.html','javascript:alert(1)','https://claudeusercontent.com/artifacts/123456',url+'\nignored']) expect(officialArtifactUrl(value),value).toBeUndefined()
  })
  it('prepares only an explicit brief for a manual web send, with no provider publication or audience claim',async()=>{
    const t=setup()
    await t.artifacts.prepare('  A small interactive checklist  ')
    expect(t.copy).toHaveBeenCalledWith(expect.stringContaining('Keep it private until I explicitly change its sharing settings.'))
    expect(t.copy.mock.calls[0][0]).toContain('A small interactive checklist')
    expect(t.navigate).toHaveBeenCalledWith(ARTIFACT_DESTINATIONS.new)
    expect(t.navigate).toHaveBeenCalledTimes(1)
  })
  it('rejects malformed briefs and external links before clipboard/navigation side effects',async()=>{
    const t=setup()
    for(const brief of [null,'','   ','x'.repeat(20001)]) await expect(t.artifacts.prepare(brief)).rejects.toThrow()
    expect(()=>t.artifacts.navigate({target:'artifact',url:'https://example.com/private'})).toThrow('officiel')
    expect(t.copy).not.toHaveBeenCalled();expect(t.navigate).not.toHaveBeenCalled()
    expect(artifactBrief('A document')).toContain('Brief:\nA document')
  })
  it('copies only the open artifact link, not a gallery/account/OAuth URL',()=>{
    const t=setup()
    for(const current of [ARTIFACT_DESTINATIONS.code,'https://claude.ai/settings','https://claude.ai/oauth/callback?code=example']) {
      t.setCurrent(current);expect(()=>t.artifacts.copyLink()).toThrow()
    }
    expect(t.copy).not.toHaveBeenCalled()
    t.setCurrent(url+'?version=2')
    t.artifacts.copyLink()
    expect(t.copy).toHaveBeenCalledWith(url)
  })
  it('surfaces browser navigation failures instead of reporting an artifact as created or public',async()=>{
    const t=setup();t.navigate.mockRejectedValue(Error('Browser unavailable'))
    await expect(t.artifacts.prepare('A dashboard')).rejects.toThrow('Browser unavailable')
    expect(t.copy).toHaveBeenCalledTimes(1)
  })
})
