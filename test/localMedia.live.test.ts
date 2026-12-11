import {statSync} from 'node:fs'
import {expect,it} from 'vitest'
import {LocalMedia} from '../src/main/localMedia'

it.skipIf(!process.env.APEX_MEDIA_EXAMPLE)('previews the actual referenced chart without changing it',async()=>{
  if(process.env.APEX_REQUIRE_ELECTRON)expect(process.versions.electron).toBeDefined()
  const path=process.env.APEX_MEDIA_EXAMPLE!,before=statSync(path),service=new LocalMedia(),preview=await service.prepare(path)
  expect(preview.kind).toBe('image');expect(preview.width).toBeGreaterThan(0);expect(preview.height).toBeGreaterThan(0)
  const response=await service.serve(new Request(preview.url,{headers:{Range:'bytes=0-7'}}))
  expect(response.status).toBe(206);expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from([137,80,78,71,13,10,26,10]))
  expect(statSync(path).mtimeMs).toBe(before.mtimeMs)
  console.log(JSON.stringify({runtime:process.versions.electron?`Electron ${process.versions.electron}`:'Node',name:preview.name,width:preview.width,height:preview.height,size:preview.size,rangeStatus:response.status,readOnly:true}))
},30000)
