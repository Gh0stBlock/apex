import {execFileSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {afterEach,describe,expect,it} from 'vitest'
import {LocalMedia,mediaRange} from '../src/main/localMedia'
import {localMediaType} from '../src/shared/localMedia'

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO98AAAAASUVORK5CYII=','base64')
const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})
function fixture(name='chart.png',bytes=png){const dir=mkdtempSync(join(tmpdir(),'apex-local-media-'));dirs.push(dir);const path=join(dir,name);writeFileSync(path,bytes);return path}

describe('Local media transport',()=>{
  it('validates an image and serves opaque references without copying file bytes into metadata',async()=>{
    const path=fixture(),service=new LocalMedia(),preview=await service.prepare(path)
    expect(preview).toMatchObject({kind:'image',name:'chart.png',mediaType:'image/png',width:1,height:1,size:png.length})
    expect(preview.url).toMatch(/^apex-media:\/\/local\/[a-f0-9]{48}$/);expect(JSON.stringify(preview)).not.toContain(path)
    expect((await service.prepare(path)).url).toBe(preview.url)
    const response=await service.serve(new Request(preview.url))
    expect(response.status).toBe(200);expect(response.headers.get('Content-Type')).toBe('image/png');expect(Buffer.from(await response.arrayBuffer())).toEqual(png)
  })
  it('streams seekable video byte ranges, suffix ranges and HEAD responses',async()=>{
    const bytes=Buffer.concat([Buffer.from([0,0,0,24]),Buffer.from('ftypisom'),Buffer.alloc(100,42)]),path=fixture('clip.mp4',bytes),service=new LocalMedia(),preview=await service.prepare(path)
    expect(preview.kind).toBe('video')
    const range=await service.serve(new Request(preview.url,{headers:{Range:'bytes=12-19'}}))
    expect(range.status).toBe(206);expect(range.headers.get('Content-Range')).toBe(`bytes 12-19/${bytes.length}`);expect(Buffer.from(await range.arrayBuffer())).toEqual(bytes.subarray(12,20))
    const suffix=await service.serve(new Request(preview.url,{headers:{Range:'bytes=-4'}}));expect(Buffer.from(await suffix.arrayBuffer())).toEqual(bytes.subarray(-4))
    const head=await service.serve(new Request(preview.url,{method:'HEAD'}));expect(head.headers.get('Accept-Ranges')).toBe('bytes');expect(head.headers.get('Content-Length')).toBe(String(bytes.length));expect(await head.text()).toBe('')
    expect((await service.serve(new Request(preview.url,{headers:{Range:'bytes=99999-'}}))).status).toBe(416)
  })
  it('rejects unrelated content, unknown URLs and changed or missing files',async()=>{
    const service=new LocalMedia()
    for(const path of [fixture('fake.png',Buffer.from('<html>Not an image</html>')),fixture('fake.mp4',Buffer.from('Not a video')),fixture('notes.txt'),fixture('empty.png',Buffer.alloc(0))])await expect(service.prepare(path)).rejects.toThrow()
    const path=fixture(),preview=await service.prepare(path)
    writeFileSync(path,'changed')
    expect((await service.serve(new Request(preview.url))).status).toBe(410)
    expect((await service.serve(new Request('apex-media://local/../../../etc/passwd'))).status).toBe(404)
    expect((await service.serve(new Request(preview.url,{method:'POST'}))).status).toBe(405)
    await expect(service.prepare('https://example.com/chart.png')).rejects.toThrow()
  })
  it('supports SVG as an image with a restrictive response policy',async()=>{
    const service=new LocalMedia(),preview=await service.prepare(fixture('logo.svg',Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40"/></svg>')))
    expect(preview).toMatchObject({kind:'image',width:80,height:40,mediaType:'image/svg+xml'})
    const response=await service.serve(new Request(preview.url,{method:'HEAD'}))
    expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'none'");expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
  })
  it('classifies media references and validates single byte ranges without guessing malformed input',()=>{
    expect(localMediaType('file:///tmp/Chart%20one.PNG#L4')?.kind).toBe('image');expect(localMediaType('/tmp/clip.webm')?.kind).toBe('video');expect(localMediaType('/tmp/file.md')).toBeUndefined()
    for(const header of ['bytes=','bytes=-0','bytes=2-1','bytes=0-1,3-4','bytes=9007199254740993-'])expect(mediaRange(header,20)).toBeUndefined()
    expect(mediaRange('bytes=2-',20)).toEqual({start:2,end:19,partial:true})
  })
  it('refuses secret locations and protected app folders, and never blocks on a FIFO (P1-1, P2-12)',async()=>{
    const path=fixture(),dir=dirname(path),ssh=join(dir,'.ssh');mkdirSync(ssh);writeFileSync(join(ssh,'shot.png'),png)
    await expect(new LocalMedia().prepare(join(ssh,'shot.png'))).rejects.toThrow('privé')
    await expect(new LocalMedia({dirs:()=>[dir]}).prepare(path)).rejects.toThrow('privé')
    const fifo=join(dir,'pipe.png');execFileSync('/usr/bin/mkfifo',[fifo])
    await expect(new LocalMedia().prepare(fifo)).rejects.toThrow('ordinaire')
    expect((await new LocalMedia().prepare(path)).kind).toBe('image')
  })
})
