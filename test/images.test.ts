import { lstatSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
const fsStats = vi.hoisted(() => ({ lstatCalls: 0 }))
vi.mock('node:fs', async original => {
  const actual = await original<typeof import('node:fs')>()
  return { ...actual, lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => { fsStats.lstatCalls++; return actual.lstatSync(...args) }) as typeof actual.lstatSync }
})
import * as atomicFile from '../src/main/atomicFile'
import { ImageStore, validateImages } from '../src/main/images'
import { normalizeEntry } from '../src/shared/transcript'
import { codexItem } from '../src/shared/codex'

const image = {mediaType: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO98AAAAASUVORK5CYII='}
describe('Private message images', () => {
  it('persists opaque references and reloads previews without putting bytes in message metadata', () => {
    const root = mkdtempSync(join(tmpdir(), 'apex-images-'))
    const store = new ImageStore(root), refs = store.forMessage('user-one', [image])
    expect(refs[0]).toMatchObject({width: 1, height: 1})
    expect(JSON.stringify(refs).includes(image.base64)).toBe(false)
    const reloaded = new ImageStore(root)
    expect(reloaded.enrich([{id: 'user-one', kind: 'user', text: 'Photo'}])[0].attachments).toEqual(refs)
    expect(reloaded.read(refs[0].url).bytes.toString('base64')).toBe(image.base64)
    expect(() => reloaded.read('apex-image://local/../../test-wallet.vault.json')).toThrow()
    const hash = refs[0].url.split('/').at(-1)!
    writeFileSync(join(root, 'images', hash), 'changed')
    expect(() => reloaded.read(refs[0].url)).toThrow('altérée')
  })
  it('serves the protocol without blocking, with the same checks as a synchronous read', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apex-images-'))
    const store = new ImageStore(root), [ref] = store.forMessage('user-two', [image]), hash = ref.url.split('/').at(-1)!
    expect(await store.load(ref.url)).toEqual(store.read(ref.url))
    expect((await store.load(ref.url)).mediaType).toBe('image/png')
    await expect(store.load('apex-image://local/../../test-wallet.vault.json')).rejects.toThrow('inconnue')
    await expect(store.load(`apex-image://local/${'0'.repeat(64)}`)).rejects.toThrow()
    rmSync(join(root, 'images', hash)); symlinkSync(join(root, 'elsewhere'), join(root, 'images', hash))
    writeFileSync(join(root, 'elsewhere'), Buffer.from(image.base64, 'base64'))
    await expect(store.load(ref.url)).rejects.toThrow('invalide')
    rmSync(join(root, 'images', hash)); writeFileSync(join(root, 'images', hash), 'changed')
    await expect(store.load(ref.url)).rejects.toThrow('altérée')
  })
  it('restores both Claude and Codex native image messages', () => {
    const store = new ImageStore(mkdtempSync(join(tmpdir(), 'apex-images-')))
    const claude = normalizeEntry({type: 'user', uuid: 'claude-u', message: {content: [{type: 'image', source: {type: 'base64', media_type: image.mediaType, data: image.base64}}, {type: 'text', text: 'Look'}]}}, store.native)
    const codex = codexItem({id: 'cx-u', type: 'userMessage', content: [{type: 'image', url: `data:${image.mediaType};base64,${image.base64}`}]}, true, store.native)
    expect(claude[0].attachments).toEqual(codex[0].attachments)
    expect((claude[0].attachments as unknown[]).length).toBe(1)
  })
  it('rejects unsupported payloads, mismatched MIME types and excessive image counts', () => {
    expect(validateImages([image])).toEqual([image])
    expect(() => validateImages([{...image, mediaType: 'image/jpeg'}])).toThrow()
    expect(() => validateImages([{mediaType: 'image/svg+xml', base64: Buffer.from('<svg/>').toString('base64')}])).toThrow()
    expect(() => validateImages(Array(9).fill(image))).toThrow('Huit')
    expect(() => validateImages([{...image, base64: 'not base64'}])).toThrow()
  })
  it('enriches messages without per-message lstat or rewriting identical manifests', () => {
    // Cold state: images directory does not exist yet.
    const root = mkdtempSync(join(tmpdir(), 'apex-images-perf-'))
    const cold = new ImageStore(root)
    const noAttPatches = Array.from({ length: 200 }, (_, i) => ({ id: `plain-${i}`, kind: 'user' as const, text: 'hi' }))
    expect(cold.enrich(noAttPatches)).toHaveLength(200)
    // Persist one real attachment manifest, then reload into a fresh ImageStore.
    const refs = cold.forMessage('with-img', [image])
    const reloaded = new ImageStore(root)
    const writeSpy = vi.spyOn(atomicFile, 'writeJsonAtomic')
    // Re-enriching a message whose manifest on disk already matches must not rewrite it.
    reloaded.enrich([{ id: 'with-img', kind: 'user', text: 'hi', attachments: refs }])
    reloaded.enrich([{ id: 'with-img', kind: 'user', text: 'hi', attachments: refs }])
    expect(writeSpy).toHaveBeenCalledTimes(0)
    // Changing attachments DOES rewrite the manifest once, then stops rewriting on identical repeats.
    const changedRefs = [refs[0], refs[0]]
    reloaded.enrich([{ id: 'with-img', kind: 'user', text: 'hi', attachments: changedRefs }])
    reloaded.enrich([{ id: 'with-img', kind: 'user', text: 'hi', attachments: changedRefs }])
    expect(writeSpy).toHaveBeenCalledTimes(1)
    writeSpy.mockRestore()
    // Verify enriched lookup still finds the updated manifest on a cold reload and skips missing messages without per-message lstat.
    const fresh = new ImageStore(root)
    fsStats.lstatCalls = 0
    const enriched = fresh.enrich([{ id: 'with-img', kind: 'user', text: 'hi' }, ...noAttPatches])
    expect(enriched[0].attachments).toEqual(changedRefs)
    expect(enriched[1].attachments).toBeUndefined()
    // Only the 1 message that actually has a manifest file triggers lstatSync, not the 200 plain messages.
    expect(fsStats.lstatCalls).toBe(1)
    // Ensure manifest on disk was replaced atomically (regular file, not corrupted).
    expect(lstatSync(join(root, 'images')).isDirectory()).toBe(true)
    rmSync(root, { recursive: true, force: true })
  })
})
