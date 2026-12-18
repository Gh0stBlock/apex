import {PreviewFeedback} from './PreviewFeedback'
import {localPreview} from '../../../shared/workbench'
import { useEffect, useRef, useState } from 'react'
import type { BrowserAction, BrowserState } from '../../../shared/types'
import { vaultTargetOrigin, type VaultEntrySummary } from '../../../shared/passwordVault'
import { api, toast, toggleBrowser, useApp } from '../store'
import { IconGlobe, IconKey, IconPlus, IconSearch, IconX } from './icons'
import { useI18n } from '../i18n'
import {useBrowserViewport} from './useBrowserViewport'
import {BrowserFindBar} from './BrowserFindBar'
import {BrowserDownloadList} from './BrowserDownloadList'
import {BrowserVaultBar} from './BrowserVaultBar'
import './browser-controls.css'
import './password-vault.css'

const EMPTY: BrowserState = { tabs: [], activeTabId: null }
const WIDTH_KEY = 'apex.browser.width'
const DEFAULT_WIDTH = 480

function loadBrowserWidth(): number {
  try {
    const value = Number(localStorage.getItem(WIDTH_KEY))
    if (Number.isFinite(value) && value >= 300 && value <= 800) return Math.round(value)
  } catch { /* Ignore storage errors in restricted environments. */ }
  return DEFAULT_WIDTH
}

export function BrowserToggle() {
  const { t } = useI18n()
  const open = useApp((s) => s.browserOpen)
  return <button type="button" className={`btn small browser-toggle${open ? ' selected' : ''}`} onClick={toggleBrowser} aria-pressed={open} aria-label={t('Afficher ou masquer le navigateur intégré')} title={t('Afficher ou masquer le navigateur intégré')}>
    <IconGlobe width={14} height={14} aria-hidden="true" />
    <span className="header-toggle-label">{t('Navigateur')}</span>
  </button>
}

export function BrowserPane({ sessionId, fullWidth=false }: { sessionId: string; fullWidth?:boolean }) {
  const { t } = useI18n()
  const live = useApp((s) => s.browsers[sessionId])
  const vaultRevision = useApp((s) => s.vaultRevision) ?? 0
  const [initial, setInitial] = useState<{id: string; state: BrowserState}>({id: sessionId, state: EMPTY})
  const [address, setAddress] = useState('')
  const [width, setWidth] = useState(loadBrowserWidth)
  const [resizing, setResizing] = useState(false)
  const [zoomMenuOpen, setZoomMenuOpen] = useState(false)
  const [vaultOpen, setVaultOpen] = useState(false)
  const [vaultMatches, setVaultMatches] = useState<VaultEntrySummary[]>([])
  const [vaultTick, setVaultTick] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const currentSession = useRef(sessionId)
  currentSession.current = sessionId
  const request = useRef(0)
  const previousTab = useRef<string | null>(null)
  const state = live ?? (initial.id === sessionId ? initial.state : EMPTY)
  const tab = state.tabs.find((item) => item.id === state.activeTabId)

  useEffect(() => {
    try { localStorage.setItem(WIDTH_KEY, String(Math.round(width))) } catch { /* Ignore storage errors. */ }
  }, [width])

  useEffect(() => {
    const ticket = ++request.current
    void api.browserState(sessionId).then((value) => { if (ticket === request.current && sessionId === currentSession.current) setInitial({id: sessionId, state: value}) }).catch((e) => { if (sessionId === currentSession.current) toast(e.message) })
    return () => { request.current++ }
  }, [sessionId])
  useEffect(() => {
    if (previousTab.current !== state.activeTabId || document.activeElement !== input.current) setAddress(tab?.url === 'about:blank' ? '' : tab?.url ?? '')
    previousTab.current = state.activeTabId
  }, [tab?.url, state.activeTabId])
  useEffect(() => {
    const url = tab?.url
    if (!url || !vaultTargetOrigin(url) || typeof api.vaultMatchUrl !== 'function') { setVaultMatches([]); return }
    let active = true
    void api.vaultMatchUrl(url).then(list => { if (active) setVaultMatches(Array.isArray(list) ? list : []) }).catch(() => { if (active) setVaultMatches([]) })
    return () => { active = false }
  }, [tab?.url, vaultRevision, vaultTick])
  useBrowserViewport(viewport,sessionId,tab?.id,resizing)
  useEffect(()=>api.onEvent(event=>{
    if(event.type!=='browser-focus' || event.sessionId!==sessionId)return
    if(event.target==='address'){input.current?.focus();input.current?.select()}
    if(event.target==='find'){const field=document.getElementById('browser-find-input') as HTMLInputElement|null;field?.focus();field?.select()}
    if(event.target==='conversations'){const field=document.getElementById('sidebar-search') as HTMLInputElement|null;field?.focus();field?.select()}
  }),[sessionId])

  const command = async (action: BrowserAction) => {
    const ticket = ++request.current
    try {
      const value = await api.browserCommand(sessionId, action)
      if (ticket !== request.current || sessionId !== currentSession.current) return
      setInitial({id: sessionId, state: value})
      if(action.kind==='navigate')void api.browserCommand(sessionId,{kind:'focusPage'}).catch(()=>{})
      if (action.kind === 'new') requestAnimationFrame(() => { if (ticket === request.current) { input.current?.focus(); input.current?.select() } })
    } catch (e) { if (sessionId === currentSession.current) toast((e as Error).message) }
  }
  const zoomPercent = Math.round((tab?.zoom ?? 1) * 100)
  const showZoomStrip = !!tab && (zoomPercent !== 100 || zoomMenuOpen)

  return (
    <aside className={`browser-pane${fullWidth?' full-width':''}`} data-session-id={sessionId} style={{ width:fullWidth?'100%':width }} aria-label={t('Navigateur intégré')}
      onFocusCapture={()=>void api.browserControlsFocused(sessionId,true).catch(()=>{})}
      onBlurCapture={event=>{if(!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))void api.browserControlsFocused(sessionId,false).catch(()=>{})}}>
      {!fullWidth && <div className="browser-resize" role="separator" aria-label={t('Largeur du navigateur', 'Browser width')} aria-orientation="vertical" tabIndex={0}
        onKeyDown={(e) => { if (e.key === 'ArrowLeft') setWidth((w) => Math.min(800, w + 24)); if (e.key === 'ArrowRight') setWidth((w) => Math.max(300, w - 24)) }}
        onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); setResizing(true) }}
        onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) setWidth(Math.max(300, Math.min(window.innerWidth - 600, window.innerWidth - e.clientX))) }}
        onPointerUp={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId); setResizing(false) }} onPointerCancel={() => setResizing(false)} onLostPointerCapture={()=>setResizing(false)} />}
      <div className="browser-tabs" role="tablist" aria-label={t('Onglets du navigateur')}>
        {state.tabs.map((item) => <div key={item.id} className={`browser-tab${item.id === state.activeTabId ? ' active' : ''}`}>
          <button type="button" role="tab" aria-selected={item.id === state.activeTabId} onClick={() => void command({ kind: 'activate', tabId: item.id })} title={item.url}>{item.loading ? '◌ ' : ''}{item.title}</button>
          <button type="button" aria-label={`${t('Fermer', 'Close')} ${item.title}`} onClick={() => void command({ kind: 'close', tabId: item.id })}><IconX width={11} height={11} /></button>
        </div>)}
        <button type="button" className="icon-button" aria-label={t('Nouvel onglet')} onClick={() => void command({ kind: 'new' })}><IconPlus width={14} height={14} /></button>
        <span className="spacer" />
        {!fullWidth && <button type="button" className="icon-button" aria-label={t('Masquer le navigateur')} onClick={toggleBrowser}><IconX width={14} height={14} /></button>}
      </div>
      <form className="browser-address" onSubmit={(e) => { e.preventDefault(); input.current?.blur(); if (address.trim()) void command({ kind: 'navigate', url: address }) }}>
        <button type="button" aria-label={t('Page précédente')} disabled={!tab?.canGoBack} onClick={() => void command({ kind: 'back' })}>←</button>
        <button type="button" aria-label={t('Page suivante')} disabled={!tab?.canGoForward} onClick={() => void command({ kind: 'forward' })}>→</button>
        <button type="button" aria-label={t('Recharger')} disabled={!tab} onClick={() => void command({ kind: 'reload' })}>↻</button>
        <input ref={input} aria-label={t('Adresse du navigateur')} placeholder={t('Adresse, recherche ou localhost:3000')} value={address} onChange={(e) => setAddress(e.target.value)} onFocus={(e) => e.target.select()} />
        {tab && <button type="button" className="browser-vault-btn" aria-label={t('Coffre de mots de passe', 'Password vault')} aria-pressed={vaultOpen} title={t('Coffre de mots de passe (remplir ou enregistrer)', 'Password vault (fill or save)')} onClick={() => setVaultOpen(v => !v)} data-testid="browser-vault-toggle"><IconKey width={13} height={13} />{vaultMatches.length > 0 && <span className="browser-vault-count">{vaultMatches.length}</span>}</button>}
        {tab && <button type="button" aria-label={t('Rechercher dans la page', 'Find in page')} title={t('Rechercher dans la page (⌘F)', 'Find in page (⌘F)')} onClick={() => void command({ kind: 'find', query: tab.find?.query ?? '' })}><IconSearch width={13} height={13} /></button>}
        {tab && <button type="button" aria-label={t('Zoom de la page', 'Page zoom')} aria-pressed={showZoomStrip} title={t('Zoom de la page', 'Page zoom')} onClick={() => setZoomMenuOpen((v) => !v)}>{zoomPercent}%</button>}
        {tab && <button type="button" className="browser-external" disabled={!/^https?:\/\//.test(tab.url)} aria-label={t('Ouvrir dans le navigateur habituel','Open in default browser')} title={t('Ouvrir cette page dans ton navigateur habituel pour utiliser ses sessions et passkeys. La session reste séparée de celle d’Apex.','Open this page in your default browser to use its sessions and passkeys. Its session stays separate from Apex.')} onClick={() => void api.openExternal(tab.url).catch(error=>toast(error.message))}><span>{t('Navigateur habituel','Default browser')}</span><span aria-hidden="true">↗</span></button>}
      </form>
      {tab && !fullWidth && sessionId !== 'workspace' && localPreview(tab.url) && <PreviewFeedback key={sessionId+':'+tab.id+':'+tab.url} session={sessionId} tab={tab.id} url={tab.url}/>}
      {showZoomStrip && <div className="browser-zoom">
        <button type="button" aria-label={t('Réduire la page','Zoom out')} onClick={()=>void command({kind:'zoom',direction:-1})}>−</button>
        <button type="button" title={t('Rétablir le zoom','Reset zoom')} onClick={()=>{void command({kind:'zoom',direction:0});setZoomMenuOpen(false)}}>{zoomPercent}%</button>
        <button type="button" aria-label={t('Agrandir la page','Zoom in')} onClick={()=>void command({kind:'zoom',direction:1})}>+</button>
      </div>}
      {tab && vaultOpen && <BrowserVaultBar key={tab.id + ':' + tab.url} sessionId={sessionId} tabUrl={tab.url} matches={vaultMatches} onClose={() => setVaultOpen(false)} onChanged={() => setVaultTick(v => v + 1)} />}
      {tab?.find && <BrowserFindBar key={tab.id} find={tab.find} command={command}/>}
      {tab?.error && <div className="browser-error" role="status">{tab.error}</div>}
      <div className="browser-viewport" ref={viewport}>
        {!tab && <div className="browser-empty"><strong>{t('Navigateur intégré')}</strong><p>{t('Ouvre une adresse ou l’aperçu local de ton app. Claude, Codex et Google Antigravity peuvent aussi naviguer, lire la page et prendre des captures ici.', 'Open a website or your local app preview. Claude, Codex and Google Antigravity can navigate, read pages and take screenshots here.')}</p></div>}
      </div>
      <BrowserDownloadList downloads={state.downloads ?? []} action={(id,action)=>void command({kind:'download',id,action})}/>
    </aside>
  )
}
