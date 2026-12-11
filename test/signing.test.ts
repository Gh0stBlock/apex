import {createRequire} from 'node:module'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {expect,it} from 'vitest'

const {profile,signingMetadata,verifySigning,signApp,looseMachO,machOFiles}=createRequire(import.meta.url)('../scripts/sign-app.cjs')
const requirement=profile.requirement
const stable=`Identifier=${profile.bundleId}\nCodeDirectory v=20500 size=1 flags=0x10000(runtime) hashes=1+7 location=embedded\nSignature size=5000\nTeamIdentifier=${profile.teamId}\n# designated => ${requirement}`
it('rejects the observed ad-hoc per-build identities instead of publishing a permission-resetting update',()=>{
  for(const hash of ['1ab8aa24af96c0e70dbe2b8ac9455ad58156c82f','492d0729031d749b93aa43ae440d76eaef7f782e']){
    expect(()=>signingMetadata(`Identifier=${profile.bundleId}\nSignature=adhoc\nTeamIdentifier=not set\n# designated => cdhash H"${hash}"`)).toThrow('ad-hoc')
  }
  expect(signingMetadata(stable)).toMatchObject({teamId:profile.teamId,requirement})
})
it('refuses missing, hash-bound or different publisher identity and verifies the Apple/team constraint',()=>{
  for(const invalid of [stable.replace(profile.teamId,'WRONGTEAM0'),stable.replace(requirement,'cdhash H"1234"'),stable.replace('anchor apple generic','identifier "anything"'),stable.replace(profile.bundleId,'another.app')])expect(()=>signingMetadata(invalid)).toThrow()
  const calls:any[]=[]
  expect(verifySigning('/fixture/Apex.app',profile,(bin:string,args:string[])=>{calls.push({bin,args});return args.includes('-d')?stable:''},()=>['/fixture/Apex.app/Contents/MacOS/Apex'])).toMatchObject({requirement,machO:1})
  expect(calls.some(call=>call.args.includes('-R') && call.args.some((arg:string)=>arg.includes('anchor apple generic') && arg.includes(profile.teamId)))).toBe(true)
})
it('refuses to sign installed or immutable staged apps',()=>{
  const dir=mkdtempSync(join(tmpdir(),'apex-signing-path-')),app=join(dir,'Apex.app')
  try{mkdirSync(app);expect(()=>signApp(app)).toThrow('mutable')}
  finally{rmSync(dir,{recursive:true,force:true})}
})
it('requires the Hardened Runtime and signs with the minimal entitlements only (P2-1)',()=>{
  expect(()=>signingMetadata(stable.replace('flags=0x10000(runtime)','flags=0x0(none)'))).toThrow('Hardened Runtime')
  const {ENTITLEMENTS}=createRequire(import.meta.url)('../scripts/sign-app.cjs'),plist=readFileSync(ENTITLEMENTS,'utf8')
  expect(plist).toContain('com.apple.security.cs.allow-jit');expect(plist).toContain('com.apple.security.device.audio-input')
  for(const loose of ['<key>com.apple.security.cs.disable-library-validation','<key>com.apple.security.cs.allow-dyld-environment-variables','<key>com.apple.security.get-task-allow'])expect(plist).not.toContain(loose)
})
it('refuses a bundle whose nested dylib keeps its ad-hoc signature (0.5.134 libffmpeg launch crash)',()=>{
  const app='/fixture/Apex.app',ffmpeg=`${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib`
  const list=()=>[`${app}/Contents/MacOS/Apex`,ffmpeg]
  const execute=(_bin:string,args:string[])=>args.at(-1)===ffmpeg?'Identifier=libffmpeg.dylib\nCodeDirectory v=20400 size=1 flags=0x20002(adhoc,linker-signed)\nSignature=adhoc\nTeamIdentifier=not set':args.includes('-d')?stable:''
  expect(()=>verifySigning(app,profile,execute,list)).toThrow('Libraries/libffmpeg.dylib')
  expect(()=>verifySigning(app,profile,(bin:string,args:string[])=>args.at(-1)===ffmpeg?stable.replace(profile.teamId,'WRONGTEAM0'):execute(bin,args),list)).toThrow('libffmpeg.dylib')
  expect(()=>verifySigning(app,profile,execute,()=>[])).toThrow('No Mach-O')
})
it('signs loose Mach-O code inside-out and leaves bundle main executables to the bundle signature',()=>{
  const dir=mkdtempSync(join(tmpdir(),'apex-signing-macho-')),app=join(dir,'Apex.app'),macho=Buffer.from([0xcf,0xfa,0xed,0xfe,0,0,0,0])
  const put=(path:string,data:Buffer|string=macho)=>{mkdirSync(join(app,path,'..'),{recursive:true});writeFileSync(join(app,path),data)}
  try{
    const framework='Contents/Frameworks/Electron Framework.framework'
    put('Contents/MacOS/Apex');put('Contents/MacOS/apex-voice');put('Contents/Info.plist','<plist/>')
    put(`${framework}/Versions/A/Electron Framework`);put(`${framework}/Versions/A/Libraries/libffmpeg.dylib`);put(`${framework}/Versions/A/Helpers/chrome_crashpad_handler`)
    put('Contents/Frameworks/Apex Helper (GPU).app/Contents/MacOS/Apex Helper (GPU)');put('Contents/Resources/app.asar.unpacked/native.node');put('Contents/Resources/tiny',Buffer.from([0xcf]))
    symlinkSync('A',join(app,framework,'Versions/Current'));symlinkSync('Versions/Current/Electron Framework',join(app,framework,'Electron Framework'))
    expect(machOFiles(app).map((file:string)=>file.slice(app.length+1))).toHaveLength(7)
    const loose=looseMachO(app).map((file:string)=>file.slice(app.length+1))
    expect(loose).toEqual([`${framework}/Versions/A/Helpers/chrome_crashpad_handler`,`${framework}/Versions/A/Libraries/libffmpeg.dylib`,'Contents/Resources/app.asar.unpacked/native.node','Contents/MacOS/apex-voice'])
  }finally{rmSync(dir,{recursive:true,force:true})}
})
