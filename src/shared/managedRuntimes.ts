export type EngineKind='claude'|'codex'|'antigravity'|'grok'
export interface RuntimeInstall {engine:EngineKind;phase:'downloading'|'verifying'|'ready'|'error'|'cancelled';downloaded:number;total:number;error?:string}
export interface RuntimeCompanion {name:string;url:string;sha256:string;bytes:number;member:string}
export interface RuntimeArtifact {version:string;publishedAt:string;url:string;sha256:string;bytes:number;member?:string;companions?:RuntimeCompanion[]}
const claude=(arch:'arm64'|'x64',sha256:string,bytes:number):RuntimeArtifact=>({version:'2.1.281',publishedAt:'2026-09-23T02:33:18Z',url:`https://downloads.claude.ai/claude-code-releases/2.1.281/darwin-${arch}/claude`,sha256,bytes})
const codex=(arch:'aarch64'|'x86_64',sha256:string,bytes:number):RuntimeArtifact=>({version:'0.162.1',publishedAt:'2026-10-09T19:44:51Z',url:`https://github.com/openai/codex/releases/download/rust-v0.162.1/codex-${arch}-apple-darwin.tar.gz`,sha256,bytes,member:`codex-${arch}-apple-darwin`})
const antigravity=(arch:'arm64'|'x64',sha256:string,bytes:number):RuntimeArtifact=>({
  version:'1.5.0',publishedAt:'2026-11-04T05:23:35Z',
  url:`https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.0/agy_cli_mac_${arch}.tar.gz`,
  sha256,bytes,member:'antigravity'
})
const grok=(arch:'aarch64'|'x86_64',publishedAt:string,sha256:string,bytes:number):RuntimeArtifact=>({
  version:'1.0.117',publishedAt,
  url:`https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-1.0.117-macos-${arch}`,
  sha256,bytes
})
/** Fixed official artifacts, reviewed more than fourteen days after publication. No shell installer/latest.
 *  They prepare a missing engine; later official Claude releases arrive through `engineUpdates.ts`. */
export const RUNTIME_ARTIFACTS:Record<EngineKind,Record<'arm64'|'x64',RuntimeArtifact>>={
  claude:{arm64:claude('arm64','a922981f6f3b55a251ef9f9dbaa0621a5f99cbcb5ca67f8a797476ccfc83f626',220931760),x64:claude('x64','a9355cbb0d291ce948efcf61a6ef397401672f64fa5e5e67bca092fed6cd9088',229263712)},
  codex:{arm64:codex('aarch64','b293a0fcdd871900a44c0a4f40a1aa401b31e02854f790ebdb8bd5d1177fd1fe',98104184),x64:codex('x86_64','d68e39d8f62639f33f7d00656554cb9c3ef7809e664a3827e62ab3ace3c21b21',107055460)},
  antigravity:{arm64:antigravity('arm64','105fb4f6181665f85cea79a9a26ef9e106ea0666b9a0904bb63a45e64951286b',61387232),x64:antigravity('x64','306bfdf4d9b14d949aa5b297fd234fa6713ce7f6a4bd4e85aaba0001a1ab69a4',66918628)},
  grok:{arm64:grok('aarch64','2026-12-18T00:51:34Z','a0a517d49790acc4001ac7ca8a32f5eb68f1d0d3950e67624b83bfa324944509',198035472),x64:grok('x86_64','2026-12-18T00:51:31Z','d9fa5ef94ea79abb71c2e50ba3365e288c434ae6e9c5df28284ecfc436fcdc67',210096064)}
}

/** Numeric x.y.z comparison; anything else sorts first. */
export function compareVersions(a:string,b:string):number {
  const parse=(value:string)=>/^\d+\.\d+\.\d+$/.test(value)?value.split('.').map(Number):undefined
  const x=parse(a),y=parse(b)
  if(!x || !y)return x?1:y?-1:0
  for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]-y[i]
  return 0
}
