import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {describe, expect, it} from 'vitest'
import {APEX_VIEW_CSP, APEX_VIEW_CSS, APEX_VIEW_MAX_CHARS, APEX_VIEW_SCRIPT, apexViewDocument, apexViewUsesChart, fencedBlockClosed} from '../src/shared/apexView'
import {ApexViews, UI_DOCUMENT_HEADERS, allowedSubframeUrl, externalHttpUrl, uiPermission} from '../src/main/apexViews'
import {unified} from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import {remarkDetails} from '../src/renderer/src/components/remarkDetails'

const CHART = '<script>/*chart*/</script>'

describe('apex-view documents', () => {
  it('wraps a fragment with the CSP first, the theme and the helper, and loads Chart.js only when used', () => {
    const plain = apexViewDocument('<p>Hi</p>', CHART)
    expect(plain.startsWith('<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"')).toBe(true)
    expect(plain).toContain(`<style>${APEX_VIEW_CSS}</style>`)
    expect(plain).toContain(`<script>${APEX_VIEW_SCRIPT}</script>`)
    expect(plain.endsWith('</head><p>Hi</p>')).toBe(true)
    expect(plain).not.toContain('/*chart*/')
    const chart = apexViewDocument('<canvas id=c></canvas><script>new Chart(c,{type:"bar",data:{labels:[],datasets:[]}})</script>', CHART)
    expect(chart.indexOf('/*chart*/')).toBeLessThan(chart.indexOf(APEX_VIEW_SCRIPT))
    expect(apexViewUsesChart('const Charter = 1')).toBe(false)
  })

  it('always opens with Apex head, so nothing in the fragment runs before the CSP and helper', () => {
    for (const fragment of ['<script>EVIL()</script><!-- <head> -->', '<script>var s="<head>"</script>', '<!DOCTYPE html><html lang="fr"><head><title>T</title></head><body>x</body></html>', '<textarea><html></textarea>']) {
      const doc = apexViewDocument(fragment, CHART)
      expect(doc.startsWith('<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"')).toBe(true)
      expect(doc.indexOf(`<script>${APEX_VIEW_SCRIPT}</script></head>`)).toBeLessThan(doc.indexOf(fragment.replace(/^<!DOCTYPE html>/, '')))
      expect(doc.match(/<!doctype/gi)).toHaveLength(1)
    }
  })

  it('forbids network, storage, navigation and nested frames', () => {
    for (const directive of ["default-src 'none'", "connect-src 'none'", "frame-src 'none'", "form-action 'none'", "base-uri 'none'", 'img-src data: blob:']) expect(APEX_VIEW_CSP).toContain(directive)
    expect(APEX_VIEW_CSP).not.toMatch(/https?:|\*|apex-view:/)
    expect(APEX_VIEW_SCRIPT.indexOf('RTCPeerConnection')).toBeLessThan(APEX_VIEW_SCRIPT.indexOf('postMessage'))
  })

  it('knows when a streamed fence is complete', () => {
    expect(fencedBlockClosed('```apex-view\n<p>x</p>\n```')).toBe(true)
    expect(fencedBlockClosed('```apex-view\n<p>x</p>')).toBe(false)
    expect(fencedBlockClosed('```apex-view')).toBe(false)
    expect(fencedBlockClosed('````apex-view\n```\n````')).toBe(true)
    expect(fencedBlockClosed('````apex-view\n```')).toBe(false)
    expect(fencedBlockClosed('~~~apex-view\nx\n   ~~~  ')).toBe(true)
  })

  it('keeps the iPhone copy of the template identical', () => {
    const swift = readFileSync(join(__dirname, '../iphone/ios/Sources/App/Core/ApexViewDocument.swift'), 'utf8')
    for (const value of [APEX_VIEW_CSS, APEX_VIEW_SCRIPT, APEX_VIEW_CSP]) expect(swift).toContain(value)
  })
})

describe('apex-view protocol', () => {
  const get = (views: ApexViews, url: string, method = 'GET') => views.serve(new Request(url, {method}))

  it('serves only registered views, with the sandbox CSP as a header', async () => {
    const views = new ApexViews()
    expect(get(views, `apex-view://v/${'a'.repeat(40)}`).status).toBe(404)
    const id = views.register('<b>chart</b>')
    expect(id).toMatch(/^[a-f0-9]{40}$/)
    expect(views.register('<b>chart</b>')).toBe(id)
    const response = get(views, `apex-view://v/${id}`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-security-policy')).toBe(APEX_VIEW_CSP)
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect((await response.text()).endsWith('</head><b>chart</b>')).toBe(true)
    expect(get(views, `apex-view://v/${id}`, 'POST').status).toBe(405)
    expect(get(views, `apex-view://v/${id}/../x`).status).toBe(404)
  })

  it('inlines the vendored Chart.js 4 only into views that use it', async () => {
    const views = new ApexViews()
    const chart = await get(views, `apex-view://v/${views.register('<script>new Chart(c,{})</script>')}`).text()
    expect(chart).toContain('Chart.js v4.6.1')
    expect(chart.indexOf('Chart.js v4.6.1')).toBeLessThan(chart.indexOf('new Chart(c'))
    expect(await get(views, `apex-view://v/${views.register('<p>no chart</p>')}`).text()).not.toContain('Chart.js v4.6.1')
    expect(get(views, 'apex-view://lib/chart.js').status).toBe(404)
  })

  it('refuses empty, non-string and oversized views and evicts the oldest', () => {
    const views = new ApexViews()
    expect(() => views.register('  ')).toThrow()
    expect(() => views.register(42)).toThrow()
    expect(() => views.register('x'.repeat(APEX_VIEW_MAX_CHARS + 1))).toThrow('View too large')
    const first = views.register('<p>0</p>')
    for (let i = 1; i <= 300; i++) views.register(`<p>${i}</p>`)
    expect(get(views, `apex-view://v/${first}`).status).toBe(404)
  })

  it('grants only clipboard writes to Apex trusted main frame, never other permissions or frames (P2-2)', () => {
    const trusted = (url: string) => url === 'apex://app/index.html'
    expect(uiPermission('clipboard-sanitized-write', {isMainFrame: true, requestingUrl: 'apex://app/index.html'}, trusted)).toBe(true)
    for (const permission of ['media', 'display-capture', 'geolocation', 'clipboard-read', 'notifications', 'openExternal', 'hid'])
      expect(uiPermission(permission, {isMainFrame: true, requestingUrl: 'apex://app/index.html'}, trusted)).toBe(false)
    expect(uiPermission('clipboard-sanitized-write', {isMainFrame: false, requestingUrl: 'apex://app/index.html'}, trusted)).toBe(false)
    expect(uiPermission('clipboard-sanitized-write', {requestingUrl: 'apex://app/index.html'}, trusted)).toBe(false)
    expect(uiPermission('clipboard-sanitized-write', {isMainFrame: true, requestingUrl: 'https://evil.example'}, trusted)).toBe(false)
  })

  it('sends views with DNS-prefetch off and same-origin resource policy, and refuses nested frames (P2-3)', () => {
    const views = new ApexViews(), id = views.register('<p>x</p>'), response = views.serve(new Request(`apex-view://v/${id}`))
    expect(response.headers.get('X-DNS-Prefetch-Control')).toBe('off')
    expect(response.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin')
    expect(allowedSubframeUrl('about:srcdoc')).toBe(false)
    expect(allowedSubframeUrl('about:blank', false)).toBe(false)
    expect(allowedSubframeUrl(`apex-view://v/${'b'.repeat(40)}`, false)).toBe(false)
    expect(UI_DOCUMENT_HEADERS['Content-Security-Policy']).not.toContain('ws://')
    expect(UI_DOCUMENT_HEADERS['Content-Security-Policy']).toContain("frame-ancestors 'none'")
  })

  it('opens only parsed http(s) URLs without credentials or control characters (P3-4)', () => {
    expect(externalHttpUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1')
    for (const bad of ['https://user:pass@example.com/', 'javascript:alert(1)', 'file:///etc/passwd', 'https://exa\u0000mple.com', 'https://example.com/\u202e', 'http://', 42])
      expect(externalHttpUrl(bad)).toBeUndefined()
  })

  it('lets sub-frames show registered views only', () => {
    expect(allowedSubframeUrl(`apex-view://v/${'b'.repeat(40)}`)).toBe(true)
    expect(allowedSubframeUrl('https://example.com')).toBe(false)
    expect(allowedSubframeUrl('apex-view://lib/chart.js')).toBe(false)
    expect(allowedSubframeUrl('apex://index.html')).toBe(false)
  })
})

describe('collapsible sections parser', () => {
  const run = (text: string) => { const processor = unified().use(remarkParse).use(remarkGfm).use(remarkDetails as never); return processor.runSync(processor.parse(text)) as unknown as {children: {type: string; children?: unknown[]}[]} }

  it('stays fast on hostile input with unclosed summaries', () => {
    const started = performance.now()
    run('<details>\n' + '<summary>x'.repeat(48_000))
    expect(performance.now() - started).toBeLessThan(1500)
  })

  it('keeps a stray summary readable instead of dropping it', () => {
    const tree = run('<details><summary>One</summary><summary>Two</summary>\n\nBody\n\n</details>')
    expect(JSON.stringify(tree)).toContain('"Two"')
    expect(tree.children[0].type).toBe('details')
  })

  it('caps <details> nesting at 16 levels and keeps outer sections balanced (P3-2)', () => {
    const depth = (node: {type: string; children?: unknown[]}): number => (node.type === 'details' ? 1 : 0) + Math.max(0, ...(node.children ?? []).map((child) => depth(child as {type: string; children?: unknown[]})))
    const tree = run('<details>'.repeat(40) + '\n\nDeep\n\n' + '</details>'.repeat(40) + '\n\nAfter')
    expect(depth(tree as never)).toBe(16)
    expect(tree.children.length).toBeGreaterThan(1)
    expect(JSON.stringify(tree.children.at(-1))).toContain('After')
  })
})
