import {execFileSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it,vi} from 'vitest'
import {OutputFiles} from '../src/main/outputFiles'
import {outputFileKind,outputOpenMode} from '../src/shared/outputFiles'
const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})
function setup(){const dir=mkdtempSync(join(tmpdir(),'apex-output-actions-'));dirs.push(dir);const source=join(dir,'report.csv'),destination=join(dir,'copy.csv');writeFileSync(source,'a,b\n1,2\n');const deps={savePath:vi.fn(async()=>destination as string|null),open:vi.fn(async()=>{}),copyImage:vi.fn(async()=>{}),imageBytes:vi.fn(async()=>Buffer.from('fixture')),protectedFiles:()=>[] as string[]};return {dir,source,destination,deps,service:new OutputFiles(deps)}}
it('streams a selected copy, atomically replaces the chosen destination and preserves the original',async()=>{
  const t=setup(),other=join(t.dir,'other.csv');writeFileSync(other,'untouched');symlinkSync(other,t.destination)
  expect(await t.service.action(t.source,'save')).toBe(true)
  expect(readFileSync(t.destination,'utf8')).toBe('a,b\n1,2\n');expect(readFileSync(t.source,'utf8')).toBe('a,b\n1,2\n');expect(readFileSync(other,'utf8')).toBe('untouched')
  expect(t.deps.open).not.toHaveBeenCalled()
})
it('reports cancellation honestly and refuses to overwrite the original or copy a changed source',async()=>{
  const t=setup();t.deps.savePath.mockResolvedValueOnce(null);expect(await t.service.action(t.source,'save')).toBe(false)
  t.deps.savePath.mockResolvedValueOnce(t.source);await expect(t.service.action(t.source,'save')).rejects.toThrow('original')
  t.deps.savePath.mockImplementationOnce(async()=>{writeFileSync(t.source,'changed source');return t.destination})
  await expect(t.service.action(t.source,'save')).rejects.toThrow('changé')
})
it('opens only on a user action and awaits image clipboard completion/failure',async()=>{
  const t=setup();await t.service.action(t.source,'open');expect(t.deps.open).toHaveBeenCalledExactlyOnceWith(realpathSync(t.source))
  await expect(t.service.action(t.source,'copyImage')).rejects.toThrow('image')
  const image=join(t.dir,'chart.png');writeFileSync(image,'fixture');t.deps.copyImage.mockRejectedValueOnce(Error('Clipboard unavailable'))
  await expect(t.service.action(image,'copyImage')).rejects.toThrow('Clipboard unavailable')
  expect(await t.service.action(image,'copyImage')).toBe(true)
})
it('rejects protected files, unsupported executables and directories',async()=>{
  const t=setup();t.deps.protectedFiles=()=>[t.source];await expect(t.service.action(t.source,'save')).rejects.toThrow('connexion')
  const executable=join(t.dir,'run.command');writeFileSync(executable,'fixture');await expect(t.service.action(executable,'open')).rejects.toThrow('format')
  await expect(t.service.action(t.dir,'save')).rejects.toThrow()
})
it('preserves protected destinations and originals selected through a directory alias',async()=>{
  const t=setup(),credentials=join(t.dir,'provider.vault.json'),alias=join(t.dir,'alias')
  writeFileSync(credentials,'private fixture');t.deps.protectedFiles=()=>[credentials]
  t.deps.savePath.mockResolvedValueOnce(credentials)
  await expect(t.service.action(t.source,'save')).rejects.toThrow('connexion')
  expect(readFileSync(credentials,'utf8')).toBe('private fixture')
  symlinkSync(t.dir,alias)
  t.deps.savePath.mockResolvedValueOnce(join(alias,'report.csv'))
  await expect(t.service.action(t.source,'save')).rejects.toThrow('original')
  expect(readFileSync(t.source,'utf8')).toBe('a,b\n1,2\n')
  t.deps.savePath.mockResolvedValueOnce(join(alias,'copy.csv'))
  expect(await t.service.action(t.source,'save')).toBe(true)
  expect(readFileSync(t.destination,'utf8')).toBe('a,b\n1,2\n')
})
it('judges the real file name: "?"/"#" suffixes never disguise a .terminal file as a PDF (P0-2)',async()=>{
  const t=setup()
  for(const name of ['report.pdf#run.terminal','notes.txt?run.command']){
    const file=join(t.dir,name);writeFileSync(file,'<plist/>')
    await expect(t.service.action(file,'open')).rejects.toThrow()
  }
  expect(t.deps.open).not.toHaveBeenCalled()
  expect(outputFileKind('/tmp/report.pdf#run.terminal')).toBeUndefined()
  expect(outputFileKind('/tmp/app.ts#L12')).toBe('document')
})
it('opens active formats as text, reveals archives and never runs them natively (P2-11)',async()=>{
  const t=setup(),reveal=vi.fn()
  const service=new OutputFiles({...t.deps,reveal})
  for(const name of ['page.html','image.svg','data.json']){const file=join(t.dir,name);writeFileSync(file,'x');await service.action(file,'open');expect(t.deps.open).toHaveBeenLastCalledWith(realpathSync(file),true)}
  const zip=join(t.dir,'bundle.zip');writeFileSync(zip,'x');await service.action(zip,'open')
  expect(reveal).toHaveBeenCalledExactlyOnceWith(realpathSync(zip))
  await expect(t.service.action(zip,'open')).rejects.toThrow('Finder')
  expect(outputOpenMode('/tmp/a.pdf')).toBe('native');expect(outputOpenMode('/tmp/a.pdf#x')).toBeUndefined();expect(outputOpenMode('/tmp/run.command')).toBeUndefined()
})
it('refuses secret files and never blocks on a FIFO (P1-1, P2-12)',async()=>{
  const t=setup(),aws=join(t.dir,'.aws');mkdirSync(aws);const key=join(aws,'credentials.csv');writeFileSync(key,'x')
  await expect(t.service.action(key,'save')).rejects.toThrow('connexion')
  const env=join(t.dir,'.env.production.md');writeFileSync(env,'x')
  await expect(t.service.action(env,'open')).rejects.toThrow('connexion')
  const vault=join(t.dir,'vault');mkdirSync(vault);const inside=join(vault,'notes.txt');writeFileSync(inside,'x')
  await expect(new OutputFiles({...t.deps,protectedDirs:()=>[vault]}).action(inside,'open')).rejects.toThrow('connexion')
  const fifo=join(t.dir,'pipe.txt');execFileSync('/usr/bin/mkfifo',[fifo])
  await expect(t.service.action(fifo,'open')).rejects.toThrow('ordinaire')
})
