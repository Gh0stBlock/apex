// Read-only package verification. Does not launch the app or read local account state.
const {readFileSync,existsSync}=require('node:fs')
const {join,resolve}=require('node:path')
const {execFileSync}=require('node:child_process')
const {createHash}=require('node:crypto')
const assert=require('node:assert/strict')
const {profile,verifySigning}=require('./sign-app.cjs')
;(async()=>{
  const project=resolve(__dirname,'..'),version=JSON.parse(readFileSync(join(project,'package.json'),'utf8')).version
  const app=resolve(process.argv[2] || join(project,`data/updates/releases/${version}/Apex.app`)),archive=join(app,'Contents/Resources/app.asar')
  const asar=await import('@electron/asar'),entries=asar.listPackage(archive).map(path=>path.replace(/^\//,''))
  const signing=verifySigning(app)
  const plist=key=>execFileSync('/usr/libexec/PlistBuddy',['-c',`Print :${key}`,join(app,'Contents/Info.plist')],{encoding:'utf8'}).trim()
  assert.equal(plist('CFBundleShortVersionString'),version);assert.equal(plist('CFBundleIdentifier'),profile.bundleId)
  assert.equal(JSON.parse(asar.extractFile(archive,'package.json').toString()).version,version)
  // Jarvis: the voice helper ships next to the main binary, arm64, protocol 1, with the usage strings.
  const helper=join(app,'Contents/MacOS/apex-voice')
  assert(existsSync(helper),'Jarvis voice helper missing from Contents/MacOS')
  assert(/arm64/.test(execFileSync('/usr/bin/lipo',['-archs',helper],{encoding:'utf8'})),'Jarvis voice helper is not arm64')
  const helperVersion=JSON.parse(execFileSync(helper,['--version'],{encoding:'utf8',timeout:10000,env:{PATH:'/usr/bin:/bin'}}).trim())
  assert.deepEqual(helperVersion,{name:'apex-voice',protocol:1},'Jarvis voice helper protocol mismatch')
  assert(/listens for your voice commands/.test(plist('NSMicrophoneUsageDescription')),'Missing NSMicrophoneUsageDescription')
  assert(/transcribes/i.test(plist('NSSpeechRecognitionUsageDescription')),'Missing NSSpeechRecognitionUsageDescription')
  for(const entry of entries){assert(!/^(?:data|audit|test|iphone|usage-analysis|\.claude)(?:\/|$)/.test(entry),`Private/source-only entry: ${entry}`);assert(!/(?:^|\/)(?:\.env(?:\.[^/]*)?|state\.json|.*\.vault\.json)$/.test(entry),`Private entry: ${entry}`)}
  const portable=readFileSync(join(project,'build/portable-rules.md'))
  assert(!entries.includes('RULES.md'),'Personal source rules must not be inside ASAR')
  assert.deepEqual(readFileSync(join(app,'Contents/Resources/RULES.md')),portable)
  assert(!/\/Users\/|cloud-setup|\/ship/.test(portable.toString()))
  let compiled=0
  for(const entry of entries.filter(path=>path.startsWith('out/'))){const stat=asar.statFile(archive,entry);if(stat.files)continue;assert(!stat.link,`Unexpected compiled symlink: ${entry}`);const file=join(project,entry);assert(existsSync(file),`Unmatched compiled asset: ${entry}`);assert.deepEqual(asar.extractFile(archive,entry),readFileSync(file),`Stale compiled asset: ${entry}`);compiled++}
  assert(compiled>=6)
  console.log(JSON.stringify({version,app,entries:entries.length,compiledAssets:compiled,portableRules:true,privateEntries:false,voiceHelper:true,signatureVerified:true,signing,asarSha256:createHash('sha256').update(readFileSync(archive)).digest('hex')},null,2))
})().catch(error=>{console.error(error);process.exitCode=1})
