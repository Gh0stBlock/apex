import {createHash} from 'node:crypto'
import chartSource from '../../vendor/chartjs/chart.umd.min.js?raw'
import {APEX_VIEW_CSP, APEX_VIEW_MAX_CHARS, apexViewDocument} from '../shared/apexView'

/** Inlined like on the iPhone: one self-contained document per view, no sub-resource to load. */
const CHART_SCRIPT = `<script>${chartSource.replace(/<\/script/gi, '<\\/script')}</script>`
const MAX_VIEWS = 300

const securityHeaders = {
  'Content-Security-Policy': APEX_VIEW_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  // No DNS side channel from <link rel=dns-prefetch> outside the CSP, and no cross-origin embedding.
  'X-DNS-Prefetch-Control': 'off',
  'Cross-Origin-Resource-Policy': 'same-origin'
}

/**
 * Views registered by the UI, served as apex-view://v/<id> to opaque-origin sandboxed iframes.
 * Only the fragments the UI registered can be served; ids are content hashes, so re-registering is free.
 */
export class ApexViews {
  private readonly views = new Map<string, string>()

  register(html: unknown): string {
    if (typeof html !== 'string' || !html.trim()) throw new Error('Empty view')
    if (html.length > APEX_VIEW_MAX_CHARS) throw new Error('View too large')
    const id = createHash('sha256').update(html).digest('hex').slice(0, 40)
    this.views.delete(id)
    this.views.set(id, html)
    while (this.views.size > MAX_VIEWS) this.views.delete(this.views.keys().next().value!)
    return id
  }

  serve(request: Request): Response {
    if (request.method !== 'GET') return new Response(null, {status: 405})
    let url: URL
    try { url = new URL(request.url) } catch { return new Response(null, {status: 400}) }
    const id = url.host === 'v' ? /^\/([a-f0-9]{40})$/.exec(url.pathname)?.[1] : undefined
    const html = id ? this.views.get(id) : undefined
    if (!html) return new Response(null, {status: 404})
    return new Response(apexViewDocument(html, CHART_SCRIPT), {headers: {...securityHeaders, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'}})
  }
}

/**
 * Sub-frames of Apex windows may only show registered views: everything else stays in the sandbox or opens outside.
 * Only direct children of Apex's page may navigate at all; a view's own nested frames never do (no srcdoc either).
 */
export function allowedSubframeUrl(url: string, directChild = true): boolean {
  return directChild && (/^apex-view:\/\/v\/[a-f0-9]{40}$/.test(url) || url === 'about:blank')
}

/**
 * Permission requests and checks on Apex's own session: only clipboard writes (copy buttons) from Apex's trusted
 * main frame. Every other permission, unknown frame or sub-frame (views) is refused.
 */
export function uiPermission(permission: string, details: {isMainFrame?: boolean; requestingUrl?: string}, trusted: (url: string) => boolean): boolean {
  return permission === 'clipboard-sanitized-write' && details.isMainFrame === true && trusted(details.requestingUrl ?? '')
}

/** HTTP headers of Apex's packaged UI documents (apex://): no Vite dev socket, no plugins, no framing. */
export const UI_DOCUMENT_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: apex-image: apex-media:; media-src 'self' blob: apex-media:; font-src 'self' data:; connect-src 'self'; frame-src apex-view:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
}

/** A safe http(s) URL for the system browser: parsed, no credentials, no control or bidi characters. */
export function externalHttpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 8192 || /[\u0000-\u0020\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(value)) return
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !url.hostname) return
    return url.href
  } catch { return }
}
