import {createServer} from 'node:net'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {expect,it} from 'vitest'
import {LocalServers} from '../src/main/localServers'

// Own ephemeral TCP fixture only, not a dev preview. No request reaches any existing application/server.
it.skipIf(process.env.APEX_LOCAL_SERVER_OS_CHECK!=='1')('observes a real local listener and its closure through macOS metadata',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'apex-server-os-')),server=createServer()
  let time=Date.now()
  try {
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
    const port=(server.address() as {port:number}).port
    const service=new LocalServers({dir,now:()=>time,source:id=>id==='fixture'?{title:'Fixture',cwd:realpathSync(process.cwd()),paths:[],texts:[`http://localhost:${port}`]}:undefined})
    const active=await service.get('fixture')
    expect(active.unavailable).toBe(false);expect(active.servers).toMatchObject([{port,pid:process.pid,state:'listening'}])
    await new Promise<void>(resolve=>server.close(()=>resolve()));time+=11000
    expect((await service.get('fixture')).servers).toMatchObject([{port,state:'stopped'}])
    console.log(JSON.stringify({os:'macOS',ownFixturePort:port,observedListening:true,observedStopped:true,existingServersUntouched:true}))
  }finally{
    if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()))
    rmSync(dir,{recursive:true,force:true})
  }
},30000)
