import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {afterEach, describe, expect, it} from 'vitest'
import {fileReferences, localFileTarget, LOCAL_FILE_PREFIX} from '../src/shared/localFiles'
import {readCode} from '../src/main/codeReader'
import type {Item} from '../src/shared/types'
import {codeLinkTarget, recentCodeFiles, MAX_CODE_BYTES} from '../src/shared/codeReader'
import {fileToReveal} from '../src/main/localFiles'
import {remarkLocalFiles} from '../src/renderer/src/components/remarkLocalFiles'

const dirs: string[] = []
afterEach(() => {for (const dir of dirs.splice(0)) rmSync(dir, {recursive:true,force:true})})

describe('Local file references', () => {
  it('recognizes explicit paths and resolves relative Markdown links against the conversation', () => {
    expect(localFileTarget('~/Claude/My file.md')).toBe('~/Claude/My file.md')
    expect(localFileTarget('/Users/alex/Claude/notes.md:12:4')).toBe('/Users/alex/Claude/notes.md:12:4')
    expect(localFileTarget('src/main.ts', '/project')).toBe('/project/src/main.ts')
    expect(localFileTarget('README.md', '/project', 'link')).toBe('/project/README.md')
    expect(localFileTarget('./My%20file.md#L12', '/project', 'link')).toBe('/project/./My file.md')
    expect(localFileTarget(LOCAL_FILE_PREFIX + encodeURIComponent('~/Claude/My file.md'))).toBe('~/Claude/My file.md')
    expect(localFileTarget('file://localhost/Users/alex/a%20b.md')).toBe('file://localhost/Users/alex/a%20b.md')
  })
  it('leaves websites, slash commands, remote files and command lines alone', () => {
    for (const value of ['https://example.com/a.md', '/ship', 'npm run test', '/usr/bin/open --args', '//remote/share', 'file://remote/share/a.md', 'javascript:alert(1)', 'data:text/plain,a', '/tmp/a\nrm -rf x', LOCAL_FILE_PREFIX+'%zz']) {
      expect(localFileTarget(value, '/project', 'link'), value).toBeUndefined()
    }
    expect(localFileTarget('README.md')).toBeUndefined()
  })
  it('links prose paths without swallowing punctuation or linking website path segments', () => {
    const text='See (/Users/alex/notes.md:12), ~/Claude/report.md. https://example.com/Users/a.md and /ship.'
    expect(fileReferences(text).map(ref=>ref.value)).toEqual(['/Users/alex/notes.md:12','~/Claude/report.md'])
    for (const ref of fileReferences(text)) expect(text.slice(ref.start,ref.end)).toBe(ref.value)
    const root:any={type:'root',children:[{type:'paragraph',children:[{type:'text',value:text},{type:'inlineCode',value:'/tmp/code.md'},{type:'link',url:'https://example.com',children:[{type:'text',value:'/tmp/existing.md'}]}]},{type:'code',value:'/tmp/block.md'}]}
    remarkLocalFiles()(root)
    expect(root.children[0].children.filter((node:any)=>node.url?.startsWith(LOCAL_FILE_PREFIX))).toHaveLength(2)
    expect(root.children[0].children.at(-1).url).toBe('https://example.com')
    expect(root.children[1]).toEqual({type:'code',value:'/tmp/block.md'})
  })
  it('reveals existing local files, including spaces, home paths and source line suffixes', () => {
    const dir=mkdtempSync(join(tmpdir(),'apex-reveal-'));dirs.push(dir)
    const file=join(dir,'My file.md');writeFileSync(file,'fixture')
    expect(fileToReveal(file)).toBe(file)
    expect(fileToReveal('~/My file.md',dir)).toBe(file)
    expect(fileToReveal(pathToFileURL(file).href+'#L12')).toBe(file)
    expect(fileToReveal(file+':12:4')).toBe(file)
    expect(fileToReveal(file+'#L12C3')).toBe(file)
    writeFileSync(file+':12','literal colon')
    expect(fileToReveal(file+':12')).toBe(file+':12')
    expect(fileToReveal(dir)).toBe(dir)
  })
  it('rejects absent, relative, nonlocal and encoded-control paths before a native action', () => {
    for (const value of [null,'','./README.md','https://example.com','file://remote/tmp/a','file:///tmp/a%00b','//remote/tmp/a','/tmp/a\nb','/nonexistent-apex-fixture-9bf2d']) expect(()=>fileToReveal(value)).toThrow()
  })
})


describe('Conversation code reader', () => {
  it('lists folders and readable source, preserves source text, and handles a missing initial folder', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apex-code-')); dirs.push(root)
    const folder = join(root, 'project')
    expect(await readCode(folder, '', [])).toEqual({kind:'error', reason:'unavailable'})
    mkdirSync(folder); mkdirSync(join(folder, 'src')); mkdirSync(join(folder, 'private'))
    const text = 'const a = "<b>"\n'
    writeFileSync(join(folder, 'src', 'a.ts'), text)
    writeFileSync(join(folder, 'README.md'), '')
    writeFileSync(join(folder, 'hidden.vault.json'), 'fixture')
    symlinkSync(root, join(folder, 'alias'))
    const read = (path: string) => readCode(folder, path, [join(folder, 'private')])
    expect(await read('')).toEqual({kind:'directory', limited:false, entries:[
      {name:'src', directory:true}, {name:'README.md', directory:false}
    ]})
    expect(await read('src/a.ts')).toEqual({kind:'file', text})
    expect(await read('README.md')).toEqual({kind:'file', text:''})
    for (const path of ['alias', 'private', 'hidden.vault.json', '../outside.ts', '/absolute.ts', 'missing.ts']) {
      expect(await read(path), path).toEqual({kind:'error', reason:'unavailable'})
    }
    writeFileSync(join(folder, 'bytes.ts'), Buffer.from([0, 255]))
    expect(await read('bytes.ts')).toEqual({kind:'error', reason:'notText'})
    writeFileSync(join(folder, 'large.ts'), Buffer.alloc(MAX_CODE_BYTES + 1))
    expect(await read('large.ts')).toEqual({kind:'error', reason:'tooLarge'})
  })
  it('surfaces the recent source files named by each provider without scanning the project', () => {
    const tool = (name: string, input: unknown): Item => ({id:name, kind:'tool', name, input, done:true})
    expect(recentCodeFiles([
      tool('Write', {file_path:'/work/src/old.ts'}), tool('Read', {file_path:'/outside/private.py'}),
      tool('Bash', {command:'cat stray.ts'}), tool('CodexPatch', {changes:[{path:'src/app.ts'}, {path:'src/old.ts'}]}),
      tool('replace_file_content', {TargetFile:'/work/src/handler.ts'})
    ], '/work')).toEqual(['src/handler.ts', 'src/app.ts', 'src/old.ts'])
  })
  it('resolves references and their line numbers only inside the selected folder', () => {
    for (const value of ['/Users/dev/app/./src/a.ts:12:2', '~/app/src/a.ts:12', 'file:///Users/dev/app/src/a.ts#L12']) {
      expect(codeLinkTarget(value, '/Users/dev/app')).toEqual({kind:'path', path:'src/a.ts', line:12})
    }
    expect(codeLinkTarget('/repo/file.ts', '/repo')?.path).toBe('file.ts')
    for (const value of ['/repo/../elsewhere.ts', '/repo/.env.local', '/repo2/file.ts', '/repo/image.png']) {
      expect(codeLinkTarget(value, '/repo')).toBeUndefined()
    }
  })
})
