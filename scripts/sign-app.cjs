// Local private-preview signing. The existing Keychain identity stays in the Keychain.
// No install, launch, TCC edits, new certificate, key export or ad-hoc fallback.
const {spawnSync}=require('node:child_process')
const {closeSync,existsSync,lstatSync,openSync,readFileSync,readSync,readdirSync,realpathSync}=require('node:fs')
const {basename,dirname,resolve,join,sep}=require('node:path')
const localProfile=join(__dirname,'../build/signing.local.json')
const profile=JSON.parse(readFileSync(existsSync(localProfile)?localProfile:join(__dirname,'../build/signing.json'),'utf8'))
const ENTITLEMENTS=join(__dirname,'../build/entitlements.mac.plist')

function run(bin,args){
  const result=spawnSync(bin,args,{encoding:'utf8',timeout:30000,maxBuffer:256*1024})
  if(result.error || result.status!==0)throw Error(`Signing command failed: ${bin}: ${result.error?.message ?? result.stderr ?? result.status}`)
  return [result.stdout,result.stderr].filter(Boolean).join('\n').trim()
}
// Mach-O magics (thin 32/64-bit, both byte orders, and universal).
const MACH_O=new Set([0xfeedface,0xfeedfacf,0xcefaedfe,0xcffaedfe,0xcafebabe,0xbebafeca])
function isMachO(file){
  const fd=openSync(file,'r')
  try{const head=Buffer.alloc(4);return readSync(fd,head,0,4,0)===4 && MACH_O.has(head.readUInt32BE(0))}
  finally{closeSync(fd)}
}
// Every Mach-O file in the bundle. Symlinks are skipped: framework aliases point at the same real files.
function machOFiles(app){
  const found=[],walk=dir=>{for(const name of readdirSync(dir).sort()){const path=join(dir,name),stat=lstatSync(path);if(stat.isSymbolicLink())continue;if(stat.isDirectory())walk(path);else if(stat.isFile() && stat.size>=4 && isMachO(path))found.push(path)}}
  walk(app);return found
}
// Main executables are signed with their bundle (.app or .framework); everything else is "loose" code.
function isBundleMain(file){
  const dir=dirname(file),name=basename(file)
  if(basename(dir)==='MacOS' && basename(dirname(dir))==='Contents')return basename(dirname(dirname(dir)))===`${name}.app`
  return basename(dirname(dir))==='Versions' && basename(dirname(dirname(dir)))===`${name}.framework`
}
// codesign --deep leaves dylibs outside standard nested-code locations (Electron's
// Framework/Versions/A/Libraries/libffmpeg.dylib) with their ad-hoc linker signature. Under the
// Hardened Runtime, library validation then kills the app at launch: every Mach-O must carry our Team ID.
function looseMachO(app,list=machOFiles){
  return list(app).filter(file=>!isBundleMain(file)).sort((a,b)=>b.split(sep).length-a.split(sep).length || a.localeCompare(b))
}
function verifyNestedTeam(app,expected=profile,execute=run,list=machOFiles){
  const files=list(app)
  if(!files.length)throw Error('No Mach-O code found in the Apex bundle.')
  const foreign=files.filter(file=>{const text=execute('/usr/bin/codesign',['-d','--verbose=2',file]);return /Signature=adhoc/.test(text) || text.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim()!==expected.teamId})
  if(foreign.length)throw Error(`Hardened Runtime library validation would refuse code not signed by team ${expected.teamId}: ${foreign.map(file=>file.slice(app.length+1)).join(', ')}`)
  return files.length
}
function signingMetadata(text,expected=profile){
  const field=name=>text.match(new RegExp(`^${name}=(.+)$`,'m'))?.[1]?.trim()
  const requirement=text.match(/^(?:# )?designated => (.+)$/m)?.[1]?.trim()
  if(field('Identifier')!==expected.bundleId || field('TeamIdentifier')!==expected.teamId || /Signature=adhoc/.test(text))throw Error('Apex needs its configured Apple signing identity; ad-hoc or different-team signing loses saved macOS permissions.')
  // Hardened Runtime blocks DYLD_INSERT_LIBRARIES and debugger attach into the signed app.
  if(!/^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*\bruntime\b[^)]*\)/m.test(text))throw Error('Apex must be signed with the Hardened Runtime (--options runtime).')
  const normalize=value=>typeof value==='string'?value.replace(/\/\*.*?\*\//g,'').replace(/\s+/g,' ').trim():''
  // Keep Apple's generated requirement intact. Pin its stable certificate name/issuer rather than
  // weakening it to an identifier-only rule or inventing a permissive custom requirement.
  if(!requirement || /\bcdhash\b/.test(requirement) || !requirement.includes('anchor apple generic') || normalize(requirement)!==normalize(expected.requirement))throw Error(`Apex designated requirement must remain certificate based across releases. Found: ${requirement ?? 'missing'}`)
  return {bundleId:expected.bundleId,teamId:expected.teamId,requirement}
}
function verifySigning(app,expected=profile,execute=run,list=machOFiles){
  execute('/usr/bin/codesign',['--verify','--deep','--strict',app])
  const metadata=signingMetadata(execute('/usr/bin/codesign',['-d','--verbose=4','-r-',app]),expected)
  execute('/usr/bin/codesign',['--verify','--strict','-R',`=identifier "${expected.bundleId}" and anchor apple generic and certificate leaf[subject.OU] = "${expected.teamId}"`,app])
  return {...metadata,machO:verifyNestedTeam(app,expected,execute,list)}
}
function signApp(app,expected=profile,execute=run,list=machOFiles){
  const project=realpathSync(join(__dirname,'..')),target=realpathSync(app)
  // Never re-sign an installed app or a version already staged/shared with the user.
  if(!target.startsWith(project+sep+'dist'+sep) || !target.endsWith(sep+'Apex.app'))throw Error('Sign only a mutable Apex.app under this project’s dist directory.')
  if(!/^[A-F0-9]{40}$/.test(expected.identity) || !/^[A-Z0-9]{10}$/.test(expected.teamId) || !/^[a-zA-Z0-9.-]+$/.test(expected.bundleId ?? ''))throw Error('Invalid pinned signing profile.')
  // Inside-out: loose dylibs and executables first, so each enclosing bundle seals their new signature.
  for(const file of looseMachO(target,list))execute('/usr/bin/codesign',['--force','--options','runtime','--sign',expected.identity,'--timestamp=none',file])
  execute('/usr/bin/codesign',['--force','--deep','--options','runtime','--entitlements',ENTITLEMENTS,'--sign',expected.identity,'--timestamp=none',target])
  return verifySigning(target,expected,execute,list)
}
module.exports={profile,signingMetadata,verifySigning,signApp,machOFiles,looseMachO,verifyNestedTeam,ENTITLEMENTS}
if(require.main===module){
  try{const app=process.argv[2];if(!app)throw Error('Usage: node scripts/sign-app.cjs dist/mac-arm64/Apex.app');console.log(JSON.stringify(signApp(resolve(app)),null,2))}
  catch(error){console.error(error.message);process.exitCode=1}
}
