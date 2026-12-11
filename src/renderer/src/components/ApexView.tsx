import {useEffect, useRef, useState} from 'react'
import {api, toast} from '../store'
import {useI18n} from '../i18n'
import {APEX_VIEW_MAX_CHARS, APEX_VIEW_MAX_HEIGHT, APEX_VIEW_MIN_HEIGHT} from '../../../shared/apexView'
import './apex-view.css'

type ViewMessage = {type: 'size'; height: number} | {type: 'open'; url: string} | {type: 'error'; message: string}

function viewMessage(data: unknown): ViewMessage | undefined {
  const message = data && typeof data === 'object' ? (data as {apexView?: unknown}).apexView : undefined
  if (!message || typeof message !== 'object') return undefined
  const m = message as Record<string, unknown>
  if (m.type === 'size' && typeof m.height === 'number' && Number.isFinite(m.height)) return {type: 'size', height: m.height}
  if (m.type === 'open' && typeof m.url === 'string' && m.url.length <= 2048 && /^https?:\/\//i.test(m.url)) return {type: 'open', url: m.url}
  if (m.type === 'error' && typeof m.message === 'string') return {type: 'error', message: m.message.slice(0, 300)}
  return undefined
}

const LINK_COOLDOWN_MS = 400

function linkLabel(url: string): string {
  try {
    // Full scheme and host, so a look-alike or plain-http target is visible before the click.
    const parsed = new URL(url)
    const path = parsed.pathname === '/' ? '' : parsed.pathname
    return `${parsed.protocol}//${parsed.host}` + (path.length > 32 ? `${path.slice(0, 31)}…` : path)
  } catch { return url.slice(0, 48) }
}

/**
 * A rich view written by the agent (```apex-view block): rendered live in an opaque-origin sandboxed
 * iframe served by the main process. It cannot reach Apex, the network or navigate. Links it asks for
 * only open after a click on Apex's own button, never from the view's script alone.
 * `deferred`: beyond the live views allowed per reply, the view waits for a click to run.
 */
export function ApexView({html, pending = false, deferred = false}: {html: string; pending?: boolean; deferred?: boolean}) {
  const {t} = useI18n()
  const box = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const pendingHeight = useRef<number | undefined>(undefined)
  const [id, setId] = useState<string>()
  const [failed, setFailed] = useState<string>()
  const [height, setHeight] = useState(160)
  const [error, setError] = useState<string>()
  const [link, setLink] = useState<string>()
  // The Open button stays inert briefly after the view changes its link: no hover-then-swap bait.
  const [linkReady, setLinkReady] = useState(false)
  const [code, setCode] = useState(false)
  const [run, setRun] = useState(!deferred)
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined')
  const tooLarge = html.length > APEX_VIEW_MAX_CHARS
  const live = !pending && !tooLarge && !code && run && visible

  // Frames only exist near the visible part of the conversation.
  useEffect(() => {
    if (visible || typeof IntersectionObserver === 'undefined' || !box.current) return
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) setVisible(true) }, {rootMargin: '600px 0px'})
    observer.observe(box.current)
    return () => observer.disconnect()
  }, [visible])

  // Registering is idempotent and refreshes the main process cache, so a view evicted meanwhile comes back.
  useEffect(() => {
    if (!live) return
    let current = true
    setFailed(undefined); setError(undefined); setLink(undefined)
    api.registerApexView(html).then((value) => { if (current) setId(value) }, (reason: unknown) => { if (current) setFailed(reason instanceof Error ? reason.message : String(reason)) })
    return () => { current = false }
  }, [html, live])

  useEffect(() => {
    let frameRequest = 0
    const listen = (event: MessageEvent) => {
      // Views run with an opaque origin: anything else posting here is not the view.
      if (!frame.current || event.source !== frame.current.contentWindow || event.origin !== 'null') return
      const message = viewMessage(event.data)
      if (message?.type === 'size') {
        pendingHeight.current = Math.min(APEX_VIEW_MAX_HEIGHT, Math.max(APEX_VIEW_MIN_HEIGHT, Math.ceil(message.height)))
        if (!frameRequest) frameRequest = requestAnimationFrame(() => { frameRequest = 0; if (pendingHeight.current !== undefined) setHeight(pendingHeight.current) })
      } else if (message?.type === 'open') setLink(message.url)
      else if (message?.type === 'error') setError(message.message)
    }
    window.addEventListener('message', listen)
    return () => { window.removeEventListener('message', listen); cancelAnimationFrame(frameRequest) }
  }, [])

  useEffect(() => {
    setLinkReady(false)
    if (!link) return
    const timer = window.setTimeout(() => setLinkReady(true), LINK_COOLDOWN_MS)
    return () => window.clearTimeout(timer)
  }, [link])

  if (pending) return <div className="apex-view apex-view-pending" role="status">{t('Vue interactive en préparation…', 'Preparing interactive view…')}</div>
  if (!run) return <div className="apex-view apex-view-pending"><button type="button" className="apex-view-run" onClick={() => setRun(true)}>{t('Afficher la vue interactive', 'Show interactive view')}</button></div>
  const showCode = code || tooLarge || failed !== undefined
  return (
    <div className="apex-view" ref={box}>
      {live && failed === undefined && id && (
        <iframe ref={frame} className="apex-view-frame" title={t('Vue interactive', 'Interactive view')} src={`apex-view://v/${id}`}
          sandbox="allow-scripts" referrerPolicy="no-referrer" allow="" style={{height}} />
      )}
      {!live && !showCode && <div className="apex-view-frame" style={{height}} aria-hidden="true" />}
      {showCode && <pre className="apex-view-code"><code>{html}</code></pre>}
      <div className="apex-view-bar">
        {tooLarge ? <span>{t('Vue trop volumineuse pour être affichée.', 'View too large to display.')}</span>
          : failed !== undefined ? <span>{t('Vue non affichée : ', 'View not shown: ')}{failed}</span>
          : error ? <span className="apex-view-error" title={error}>{t('Erreur dans la vue : ', 'Error in view: ')}{error}</span> : <span />}
        {link && <button type="button" className="apex-view-link" title={link} disabled={!linkReady} onClick={() => { if (!linkReady) return; const url = link; setLink(undefined); void api.openExternal(url).catch((reason: Error) => toast(reason.message)) }}>{t('Ouvrir ', 'Open ')}{linkLabel(link)} ↗</button>}
        {!tooLarge && failed === undefined && <button type="button" className="apex-view-toggle" aria-pressed={code} onClick={() => setCode((value) => !value)}>{code ? t('Vue', 'View') : t('Code', 'Code')}</button>}
      </div>
    </div>
  )
}
