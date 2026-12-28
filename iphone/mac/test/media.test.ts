import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { appendFile, open } from 'node:fs/promises'
import { ConversationMedia, conversationMediaReferences, MEDIA_CHUNK } from '../src/media'
import { PNG_BYTES } from './helpers'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'apex-media-test-')); roots.push(root)
  const home = join(root, 'home'), work = join(home, 'Claude/work'), secret = join(home, 'Library'), data = join(home, 'data'), temporary = join(root, 'temporary')
  for (const p of [work, secret, data, temporary]) mkdirSync(p, { recursive: true })
  return { root, home, work, secret, data, temporary, media: new ConversationMedia({ home, temporary, excluded: [secret, data] }) }
}

describe('conversation media references', () => {
  it('recognizes Markdown, inline-code and absolute references, including encoded spaces', () => {
    const text = '![Preview](images/one.png)\n[Clip](<./clips/my clip.mp4>)\n`./report.pdf`\n~/Claude/audio.m4a\n[Other](file:///Users/alex/My%20Files/two.png)'
    expect(conversationMediaReferences(text, '/Users/alex/Claude/work')).toEqual([
      '/Users/alex/Claude/work/images/one.png', '/Users/alex/Claude/work/./clips/my clip.mp4',
      '/Users/alex/My Files/two.png', '/Users/alex/Claude/work/./report.pdf', '~/Claude/audio.m4a'
    ])
  })
  it('does not grant fenced code, website URLs, HTML, commands or remote file hosts', () => {
    const text = '```sh\ncat ~/secret.pdf\n```\n~~~\n![hidden](./hidden.png)\n~~~\n<img src="~/also.png">\n<div>\n[Hidden](~/secret.pdf)\n</div>\n<!--\n[Comment](~/secret.pdf)\n-->\n[Web](https://example.com/private.mp4)\n`cat ~/not-a-reference.pdf`\n[Foreign](file://evil.local/a.png)'
    expect(conversationMediaReferences(text, '/Users/alex/Claude/work')).toEqual([])
  })
  it('deduplicates references and leaves unsupported executable/html/archive/svg formats out', () => {
    expect(conversationMediaReferences('[A](./one.png) `./one.png` [B](./site.html) [C](./archive.zip) ![D](./icon.svg) [E](logo.SVG)', '/Users/alex/work')).toEqual(['/Users/alex/work/./one.png'])
  })
})

describe('conversation media capabilities', () => {
  it('serves only files inside the conversation folder (or temporary outputs), never elsewhere in the home', async () => {
    const t = setup(), elsewhere = join(t.home, 'Documents'); mkdirSync(elsewhere)
    writeFileSync(join(elsewhere, 'tax.png'), PNG_BYTES); writeFileSync(join(t.work, 'ok.png'), PNG_BYTES); writeFileSync(join(t.temporary, 'shot.png'), PNG_BYTES)
    const refs = await t.media.list('p', 'c', `![A](${join(elsewhere, 'tax.png')}) ![B](ok.png) ![C](${join(t.temporary, 'shot.png')})`, t.work)
    expect(refs.map((ref) => ref.name).sort()).toEqual(['ok.png', 'shot.png'])
    expect(await t.media.list('p', 'c2', `![A](${join(t.work, 'ok.png')})`, '')).toEqual([])
  })

  it('rejects growth after stat before invoking the preview decoder', async () => {
    const t = setup(), path = join(t.work, 'one.png'); writeFileSync(path, PNG_BYTES)
    let decoded = false
    const media = new ConversationMedia({ home: t.home, temporary: t.temporary, excluded: [], preview: async () => { decoded = true; return { data: PNG_BYTES, type: 'image/png' } } })
    const [ref] = await media.list('p', 'c', '![One](one.png)', t.work)
    const file = await open(path, 'r'), prototype = Object.getPrototypeOf(file), stat = prototype.stat
    await file.close()
    let armed = true
    prototype.stat = async function (...args: unknown[]) {
      const info = await stat.apply(this, args)
      if (armed && info.size === PNG_BYTES.length) { armed = false; await appendFile(path, Buffer.alloc(2 * 1024 * 1024, 7)) }
      return info
    }
    try { await expect(media.read('p', 'c', ref.id, 0, MEDIA_CHUNK, true)).rejects.toMatchObject({ code: 'changed' }) }
    finally { prototype.stat = stat }
    expect(decoded).toBe(false)
  })

  it('issues opaque device/conversation-bound ids and reads the exact bytes', async () => {
    const t = setup(); writeFileSync(join(t.work, 'one.png'), PNG_BYTES)
    const [ref] = await t.media.list('phone', 'conversation', '![One](one.png)', t.work)
    expect(ref).toMatchObject({ name: 'one.png', kind: 'image', mediaType: 'image/png', size: PNG_BYTES.length, width: 1, height: 1, available: true })
    expect(ref.id).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(JSON.stringify(ref)).not.toContain(t.home)
    expect((await t.media.read('phone', 'conversation', ref.id, 0, MEDIA_CHUNK)).data).toEqual(PNG_BYTES)
    await expect(t.media.read('other-phone', 'conversation', ref.id, 0, MEDIA_CHUNK)).rejects.toMatchObject({ code: 'not_found' })
    await expect(t.media.read('phone', 'other-conversation', ref.id, 0, MEDIA_CHUNK)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('retains a stable capability across repeated manifests and supports bounded video chunks', async () => {
    const t = setup(), clip = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(MEDIA_CHUNK + 200, 7)])
    writeFileSync(join(t.work, 'clip.mp4'), clip)
    const [a] = await t.media.list('p', 'c', '[Video](clip.mp4)', t.work), [b] = await t.media.list('p', 'c', '[Video](clip.mp4)', t.work)
    expect(a.id).toBe(b.id)
    expect((await t.media.read('p', 'c', a.id, 0, MEDIA_CHUNK)).data.length).toBe(MEDIA_CHUNK)
    const last = await t.media.read('p', 'c', a.id, MEDIA_CHUNK, MEDIA_CHUNK)
    expect(last.data).toEqual(clip.subarray(MEDIA_CHUNK)); expect(last.offset).toBe(MEDIA_CHUNK); expect(last.size).toBe(clip.length)
    await expect(t.media.read('p', 'c', a.id, 0, MEDIA_CHUNK + 1)).rejects.toMatchObject({ code: 'bad_request' })
    await expect(t.media.read('p', 'c', a.id, -1, 8)).rejects.toMatchObject({ code: 'bad_request' })
  })

  it('refuses protected roots, hidden files, external symlinks and unrelated absolute files', async () => {
    const t = setup()
    for (const p of [join(t.secret, 'private.png'), join(t.data, 'key.png'), join(t.work, '.hidden.png'), join(t.root, 'outside.png')]) writeFileSync(p, PNG_BYTES)
    symlinkSync(join(t.secret, 'private.png'), join(t.work, 'alias.png'))
    const text = [join(t.secret, 'private.png'), join(t.data, 'key.png'), join(t.work, '.hidden.png'), join(t.work, 'alias.png'), join(t.root, 'outside.png')].map((p) => `[file](${p})`).join('\n')
    expect(await t.media.list('p', 'c', text, t.work)).toEqual([])
  })

  it('allows only explicitly resolved private attachment copies, not arbitrary data files', async () => {
    const t = setup(), imported = join(t.data, 'attachments'), file = join(imported, 'report.pdf')
    mkdirSync(imported); writeFileSync(file, '%PDF-1.7\nsynthetic header')
    const media = new ConversationMedia({ home: t.home, temporary: t.temporary, excluded: [t.data], importedRoot: imported })
    expect(await media.list('p', 'c', `[document](${file})`, t.work)).toEqual([])
    expect(await media.list('p', 'c', '', t.work, [file])).toMatchObject([{ name: 'report.pdf', kind: 'document', available: true }])
  })

  it('refuses changed or symlink-substituted files after a descriptor was issued', async () => {
    const t = setup(), file = join(t.work, 'one.png'); writeFileSync(file, PNG_BYTES)
    const [ref] = await t.media.list('p', 'c', '![Image](one.png)', t.work)
    writeFileSync(file, Buffer.concat([PNG_BYTES, Buffer.from('new')]))
    await expect(t.media.read('p', 'c', ref.id, 0, 100)).rejects.toMatchObject({ code: 'changed' })
    rmSync(file); writeFileSync(join(t.secret, 'key.png'), PNG_BYTES); symlinkSync(join(t.secret, 'key.png'), file)
    await expect(t.media.read('p', 'c', ref.id, 0, 100)).rejects.toMatchObject({ code: 'changed' })
  })

  it('invalidates capabilities on revocation and epoch/access reset', async () => {
    const t = setup(); writeFileSync(join(t.work, 'one.png'), PNG_BYTES)
    const [first] = await t.media.list('p', 'c', '![One](one.png)', t.work)
    t.media.endDevice('p')
    await expect(t.media.read('p', 'c', first.id, 0, 100)).rejects.toMatchObject({ code: 'not_found' })
    const [second] = await t.media.list('p', 'c', '![One](one.png)', t.work)
    t.media.clear()
    await expect(t.media.read('p', 'c', second.id, 0, 100)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('checks content magic and limits manifests to eight entries', async () => {
    const t = setup(); writeFileSync(join(t.work, 'fake.png'), 'not an image')
    expect(await t.media.list('p', 'c', '![Fake](fake.png)', t.work)).toEqual([])
    const text = Array.from({ length: 12 }, (_, i) => { writeFileSync(join(t.work, `${i}.png`), PNG_BYTES); return `![${i}](${i}.png)` }).join('\n')
    expect(await t.media.list('p', 'c', text, t.work)).toHaveLength(8)
    const svgPath = join(t.work, 'icon.svg')
    writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"></svg>')
    expect(await t.media.list('p', 'c', '![Icon](icon.svg)', t.work, [svgPath])).toEqual([])
  })

  it('returns a raster preview and discards an in-flight preview after reset', async () => {
    const t = setup(); writeFileSync(join(t.work, 'one.png'), PNG_BYTES)
    let finish!: () => void
    const media = new ConversationMedia({ home: t.home, temporary: t.temporary, excluded: [], preview: async () => { await new Promise<void>((r) => { finish = r }); return { data: PNG_BYTES, type: 'image/png' } } })
    const [ref] = await media.list('p', 'c', '![One](one.png)', t.work)
    const pending = media.read('p', 'c', ref.id, 0, 100, true)
    while (!finish) await new Promise((r) => setTimeout(r, 1))
    media.clear(); finish()
    await expect(pending).rejects.toMatchObject({ code: 'changed' })
  })
})
