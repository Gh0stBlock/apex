import {createRequire} from 'node:module'
import {execFileSync} from 'node:child_process'
import {copyFileSync,mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {expect,it} from 'vitest'

it.skipIf(process.env.APEX_TEST_SIGNING!=='1')('keeps one certificate-based requirement across different signed binaries without launching or changing TCC',()=>{
  const {profile,verifySigning}=createRequire(import.meta.url)('../scripts/sign-app.cjs'),dir=mkdtempSync(join(tmpdir(),'apex-signing-'))
  const run=(args:string[])=>execFileSync('/usr/bin/codesign',args,{encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']})
  try{
    const signed=[]
    for(const version of ['0.0.1','0.0.2']){
      const app=join(dir,version,'Apex.app'),contents=join(app,'Contents');mkdirSync(join(contents,'MacOS'),{recursive:true})
      copyFileSync(version==='0.0.1'?'/usr/bin/true':'/usr/bin/false',join(contents,'MacOS/Apex'))
      writeFileSync(join(contents,'Info.plist'),`<?xml version="1.0"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${profile.bundleId}</string><key>CFBundleExecutable</key><string>Apex</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>${version}</string></dict></plist>`)
      run(['--force','--options','runtime','--sign',profile.identity,'--timestamp=none',app])
      signed.push({app,...verifySigning(app)})
    }
    expect(signed[0].requirement).toBe(signed[1].requirement)
    run(['--verify','--strict','-R','='+signed[0].requirement,signed[1].app])
    run(['--verify','--strict','-R','='+signed[1].requirement,signed[0].app])
    console.log(JSON.stringify({stableAcrossBinaries:true,mutualRequirementChecks:true,teamId:profile.teamId,requirement:signed[0].requirement,appLaunched:false,tccModified:false}))
  }finally{rmSync(dir,{recursive:true,force:true})}
},70000)
