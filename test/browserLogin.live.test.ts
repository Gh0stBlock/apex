import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {expect,it} from 'vitest'
import {BrowserLogin} from '../src/main/browserLogin'
it.skipIf(process.env.APEX_TEST_BROWSER_LOGIN!=='1')('starts the official browser-only sign-in in an anonymous profile without opening a browser or completing authentication',async()=>{
  const root=mkdtempSync(join(tmpdir(),'apex-browser-auth-')),binary=join(process.env.HOME!,'.local/share/claude/versions/2.1.281')
  let opened='';const service=new BrowserLogin({open:async url=>{opened=url},finished:()=>{}})
  try {
    await service.start('isolated',binary,root,{HOME:root,CLAUDE_CONFIG_DIR:root,CLAUDE_SECURESTORAGE_CONFIG_DIR:root,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1'})
    const url=new URL(opened);expect(['claude.ai','claude.com']).toContain(url.hostname);expect(url.searchParams.has('code_challenge')).toBe(true)
    console.log(JSON.stringify({nativeVersion:'2.1.281',browserOpened:false,authenticationCompleted:false,authorizationHost:url.hostname,pkce:true,anonymousProfile:true}))
  }finally{service.dispose();rmSync(root,{recursive:true,force:true})}
},30000)
