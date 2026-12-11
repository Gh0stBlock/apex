// Opt in: public official downloads, anonymous native profiles, no model turn or account sign-in.
import {mkdtempSync,rmSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {expect,it} from 'vitest'
import {ManagedRuntimes,installedManagedRuntime} from '../src/main/managedRuntimes'
import {CodexServer} from '../src/main/codexRpc'

it.skipIf(process.env.APEX_TEST_RUNTIME_DOWNLOADS!=='1')('downloads and verifies both pinned Mac runtimes and starts the anonymous Codex app-server',async()=>{
  const root=mkdtempSync(join(tmpdir(),'apex-official-runtimes-')),service=new ManagedRuntimes(root)
  try {
    for(const engine of ['claude','codex'] as const){const path=await service.install(engine);expect(installedManagedRuntime(root,engine)).toBe(path);expect(service.snapshot().find(row=>row.engine===engine)?.phase).toBe('ready')}
    const home=join(root,'anonymous-home');mkdirSync(join(home,'.codex'),{recursive:true})
    const server=new CodexServer(installedManagedRuntime(root,'codex')!,{HOME:home,CODEX_HOME:join(home,'.codex'),PATH:'/usr/bin:/bin:/usr/sbin:/sbin'})
    try {await server.start();const status=await server.call('account/read',{refreshToken:false});expect(status.account).toBeNull()}
    finally {await server.stop()}
  }finally {service.dispose();rmSync(root,{recursive:true,force:true})}
},600000)
