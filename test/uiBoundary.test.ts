import { describe, expect, it } from 'vitest'
import { rendererAssetPath, trustedRendererUrl } from '../src/main/uiBoundary'

describe('Native renderer trust boundary', () => {
  const file = '/Applications/Apex.app/Contents/Resources/app.asar/out/renderer/index.html'
  it('accepts the app document with detached-window parameters and denies unrelated files', () => {
    expect(trustedRendererUrl(`file://${file}?conversation=one&detached=1`, file)).toBe(true)
    expect(trustedRendererUrl('file:///etc/passwd', file)).toBe(false)
    expect(trustedRendererUrl(`file://other-host${file}`, file)).toBe(false)
  })
  it('rejects a lookalike dev origin, alternate path and embedded credentials', () => {
    const dev = 'http://localhost:5173'
    expect(trustedRendererUrl(`${dev}/?conversation=one`, file, dev)).toBe(true)
    expect(trustedRendererUrl('http://localhost:51730/', file, dev)).toBe(false)
    expect(trustedRendererUrl('http://localhost:5173@attacker.example/', file, dev)).toBe(false)
    expect(trustedRendererUrl('http://localhost:5173/untrusted.html', file, dev)).toBe(false)
    expect(trustedRendererUrl('http://user:password@localhost:5173/', file, dev)).toBe(false)
    expect(trustedRendererUrl('https://localhost:5173/', file, dev)).toBe(false)
    expect(trustedRendererUrl('not a URL', file, dev)).toBe(false)
  })
  it('serves only app assets and rejects filesystem escape paths', () => {
    const root = '/private/app/out/renderer'
    expect(rendererAssetPath('apex://app/assets/app.js', root)).toBe(`${root}/assets/app.js`)
    expect(trustedRendererUrl('apex://app/index.html?detached=1', file, 'apex://app/index.html')).toBe(true)
    expect(trustedRendererUrl('apex://other/index.html', file, 'apex://app/index.html')).toBe(false)
    for (const url of ['apex://app/%2e%2e%2f%2e%2e%2fsecret.json', 'apex://app/assets/file.map', 'apex://other/assets/app.js', 'apex://user:password@app/index.html']) expect(() => rendererAssetPath(url, root)).toThrow()
  })
})
