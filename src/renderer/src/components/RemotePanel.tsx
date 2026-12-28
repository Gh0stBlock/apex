// Settings > iPhone: the switch (off by default), pairing with a QR code and a 6-digit code to
// compare, the paired devices with revocation, the APNs key for notifications.

import { useEffect, useState } from 'react'
import type { RemoteView, TailscaleAction } from '../../../shared/remote'
import { useI18n } from '../i18n'
import { dateLocale } from '../time'
import { ipcErrorText, ToggleRow } from './ui'
import './remote-panel.css'

const remote = window.apexRemote
const TESTFLIGHT_URL = 'https://testflight.apple.com/join/bC5wg7WY'
const TESTFLIGHT_LABEL = 'testflight.apple.com/join/bC5wg7WY'
// Vision-verified QR matrix (31x31, EC level M) for TESTFLIGHT_URL.
const TESTFLIGHT_QR = [
  '0000000000000000000000000000000',
  '0111111100101100111110011111110',
  '0100000101001011111110010000010',
  '0101110100100100110101010111010',
  '0101110100110101100111010111010',
  '0101110101010000000110010111010',
  '0100000100111101101110010000010',
  '0111111101010101010101011111110',
  '0000000000110011001110000000000',
  '0101010100100010011100000100100',
  '0111110011111110010001110010010',
  '0010100101110010001000110101110',
  '0101010001011011011010110000100',
  '0011111111111111111001111010110',
  '0110000011100111001001110010010',
  '0100001101111010011101101010110',
  '0001110001100111011101101010100',
  '0111111110000000111011111010110',
  '0001101010101111010000110011010',
  '0100010100000110001001001100110',
  '0011100010100011101111000010100',
  '0100000101011100111001111100000',
  '0000000001000001010001000101110',
  '0111111100010101000011010110110',
  '0100000100100011011101000110110',
  '0101110101111101111101111100000',
  '0101110100100110010010001101110',
  '0101110101111010011000001110010',
  '0100000100101011001111001000100',
  '0111111101110001111011101110110',
  '0000000000000000000000000000000'
]

function Qr({ rows, className = 'remote-qr', label = 'QR code' }: { rows: string[]; className?: string; label?: string }) {
  if (!rows.length) return <div className="remote-qr-loading muted small">…</div>
  const quiet = 4, size = rows.length + quiet * 2
  let d = ''
  rows.forEach((row, y) => { for (let x = 0; x < row.length; x++) if (row[x] === '1') d += `M${x + quiet} ${y + quiet}h1v1h-1z` })
  return <svg className={className} viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" role="img" aria-label={label}><rect width={size} height={size} fill="#fff" /><path d={d} fill="#000" /></svg>
}

function Countdown({ until }: { until: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(id) }, [])
  const left = Math.max(0, Math.round((until - now) / 1000))
  return <span className="mono">{Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}</span>
}

export function RemotePanel({ embedded = false }: { embedded?: boolean } = {}) {
  const { t, language } = useI18n()
  const remoteApi = typeof window !== 'undefined' ? window.apexRemote : remote
  const [view, setView] = useState<RemoteView | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null), [copiedLink, setCopiedLink] = useState(false)

  useEffect(() => {
    if (!remoteApi) return
    void remoteApi.state().then(setView)
    const off = remoteApi.onChange(setView)
    // Closing Settings ends a pairing in progress: the QR code never outlives the panel.
    return () => { off(); void remoteApi.endPairing() }
  }, [remoteApi])

  const run = async (p: Promise<RemoteView>) => {
    setBusy(true); setError(null)
    try { setView(await p) } catch (e) { setError(ipcErrorText(e)) } finally { setBusy(false) }
  }

  const runTailscale = (action: TailscaleAction) => {
    if (!remoteApi?.tailscaleAction) return
    void run(remoteApi.tailscaleAction(action))
  }

  const openTestFlight = () => {
    void window.relais?.openExternal?.(TESTFLIGHT_URL)
  }

  const copyTestFlightUrl = () => {
    void navigator.clipboard?.writeText(TESTFLIGHT_URL).then(() => {
      setCopiedLink(true)
      window.setTimeout(() => setCopiedLink(false), 1800)
    }).catch(() => undefined)
  }

  if (!view || !remoteApi) return null
  const on = view.enabled, p = view.pairing, tsSetup = view.tailscaleSetup
  const status = {
    off: t('Coupé', 'Off'), starting: t('Démarrage…', 'Starting…'), on: t('Actif sur', 'On at') + (view.host ? ` ${view.host}` : ''),
    'waiting-tailscale': t('En attente de Tailscale', 'Waiting for Tailscale'), error: view.error ?? t('Erreur', 'Error')
  }[view.status]

  const tailscaleGuidance = (() => {
    if (view.status !== 'waiting-tailscale') return null
    switch (tsSetup) {
      case 'not-installed':
        return {
          code: 'not-installed',
          title: t('Tailscale n’est pas installé dans Applications', 'Tailscale is not installed in Applications'),
          detail: t('Installe Tailscale pour Mac dans Applications puis connecte-toi avec ton compte.', 'Install Tailscale for Mac in Applications, then sign in with your account.'),
          primaryLabel: t('Installer Tailscale', 'Install Tailscale'),
          primaryAction: 'install-mac' as TailscaleAction
        }
      case 'stopped':
        return {
          code: 'stopped',
          title: t('Tailscale est fermé ou arrêté sur ce Mac', 'Tailscale is closed or stopped on this Mac'),
          detail: t('Ouvre Tailscale et active la connexion dans la barre des menus.', 'Open Tailscale and turn on the connection in the menu bar.'),
          primaryLabel: t('Ouvrir Tailscale', 'Open Tailscale'),
          primaryAction: 'open-mac' as TailscaleAction
        }
      case 'needs-login':
        return {
          code: 'needs-login',
          title: t('Tailscale attend ta connexion', 'Tailscale needs sign-in'),
          detail: t('Ouvre Tailscale dans la barre des menus et connecte-toi (Google, Apple, Microsoft ou GitHub).', 'Open Tailscale in the menu bar and sign in (Google, Apple, Microsoft or GitHub).'),
          primaryLabel: t('Se connecter dans Tailscale', 'Sign in to Tailscale'),
          primaryAction: 'open-mac' as TailscaleAction
        }
      case 'no-magic-dns':
        return {
          code: 'no-magic-dns',
          title: t('MagicDNS est désactivé sur ton réseau Tailscale', 'MagicDNS is off on your Tailscale network'),
          detail: t('Active MagicDNS dans la console Tailscale pour attribuer un nom .ts.net à ce Mac.', 'Turn on MagicDNS in the Tailscale admin console so this Mac gets a .ts.net name.'),
          primaryLabel: t('Activer MagicDNS', 'Enable MagicDNS'),
          primaryAction: 'open-dns' as TailscaleAction
        }
      case 'mismatch':
        return {
          code: 'mismatch',
          title: t('Le compte ou le réseau Tailscale a changé', 'Your Tailscale account or network changed'),
          detail: t('Coupe puis réactive l’accès iPhone pour basculer sur le nouveau réseau Tailscale.', 'Turn iPhone access off and back on to use the new Tailscale network.'),
          primaryLabel: null,
          primaryAction: null
        }
      default:
        return {
          code: 'unknown',
          title: t('Tailscale n’est pas prêt sur ce Mac', 'Tailscale is not ready on this Mac'),
          detail: t('Vérifie que Tailscale est installé dans Applications, ouvert et connecté.', 'Check that Tailscale is installed in Applications, open and connected.'),
          primaryLabel: t('Ouvrir Tailscale', 'Open Tailscale'),
          primaryAction: 'open-mac' as TailscaleAction
        }
    }
  })()

  const content = <>
    {!embedded && <>
      <h3>iPhone</h3>
      <ToggleRow small checked={on} disabled={busy} onChange={checked => void run(remoteApi.setEnabled(checked))}>{t('Accès depuis l’app Apex de mon iPhone, par Tailscale uniquement', 'Access from the Apex app on my iPhone, over Tailscale only')}</ToggleRow>
    </>}
    <div className={`muted small${view.status === 'error' ? ' remote-error' : ''}`}>{status}</div>
    {error && <div className="small remote-error">{error}</div>}
    {tailscaleGuidance && (
      <div className="remote-tailscale-card" data-tailscale-setup={tailscaleGuidance.code}>
        <strong className="small">{tailscaleGuidance.title}</strong>
        <div className="muted small">{tailscaleGuidance.detail}</div>
        <div className="field-row">
          {tailscaleGuidance.primaryLabel && tailscaleGuidance.primaryAction && (
            <button type="button" className="btn small primary" disabled={busy} onClick={() => runTailscale(tailscaleGuidance.primaryAction!)}>
              {tailscaleGuidance.primaryLabel}
            </button>
          )}
          {tailscaleGuidance.code === 'unknown' && (
            <button type="button" className="btn small" disabled={busy} onClick={() => runTailscale('install-mac')}>
              {t('Installer Tailscale', 'Install Tailscale')}
            </button>
          )}
          <button type="button" className="btn small" disabled={busy} onClick={() => runTailscale('recheck')}>
            {t('Revérifier', 'Check again')}
          </button>
        </div>
      </div>
    )}
    {on && view.watchdog === 'missing' && <div className="small remote-error" data-watchdog="missing">{t('Gardien inactif : si Apex se bloque, il ne sera pas relancé tout seul. Autorise « Apex » dans Réglages Système > Général > Ouverture (éléments en arrière-plan).', 'Watchdog inactive: if Apex freezes, it will not restart by itself. Allow “Apex” in System Settings > General > Login Items (background items).')}</div>}
    {on && view.watchdog === 'ok' && <div className="muted small" data-watchdog="ok">{t('Gardien actif : relance Apex s’il se bloque.', 'Watchdog on: restarts Apex if it freezes.')}</div>}

    {on && view.status === 'on' && <>
      {(p.phase === 'idle' || p.phase === 'allowed' || p.phase === 'refused') && (
        <div className="field-row">
          {p.phase === 'allowed' && <span className="small">{t('Appairé :', 'Paired:')} {p.name}</span>}
          {p.phase === 'refused' && <span className="small muted">{t('Appairage refusé.', 'Pairing refused.')}</span>}
          <span className="spacer" />
          <button type="button" className="btn small" disabled={busy} onClick={() => void run(remoteApi.startPairing())}>{t('Connecter un iPhone', 'Connect an iPhone')}</button>
        </div>
      )}
      {p.phase === 'open' && (
        <div className="remote-pair">
          <Qr rows={p.matrix} />
          <div className="remote-pair-text">
            <strong>{t('Scanne ce code depuis l’app Apex de l’iPhone', 'Scan this code from the Apex app on the iPhone')}</strong>
            <div className="muted small">{t('Usage unique. Expire dans', 'Single use. Expires in')} <Countdown until={p.expiresAt} /></div>
            <div className="muted small">{t('Tailscale doit être actif sur l’iPhone.', 'Tailscale must be on on the iPhone.')}</div>
            <button type="button" className="btn small" onClick={() => void run(remoteApi.endPairing())}>{t('Annuler')}</button>
          </div>
        </div>
      )}
      {p.phase === 'confirm' && (
        <div className="remote-confirm">
          <strong>{t('Autoriser', 'Allow')} « {p.name} » ?</strong>
          <div className="remote-code mono">{p.code.slice(0, 3)} {p.code.slice(3)}</div>
          <div className="muted small">{t('Le même code doit s’afficher sur l’iPhone. Sinon, refuse.', 'The same code must show on the iPhone. If not, refuse.')} <Countdown until={p.expiresAt} /></div>
          <div className="field-row"><span className="spacer" /><button type="button" className="btn small" onClick={() => void run(remoteApi.decidePairing(false))}>{t('Refuser')}</button><button type="button" className="btn small primary" onClick={() => void run(remoteApi.decidePairing(true))}>{t('Autoriser')}</button></div>
        </div>
      )}
      {view.devices.length === 0 && p.phase === 'idle' && (
        <details className="remote-setup-guide" data-setup-guide="true" open>
          <summary className="small">{t('Première installation sur iPhone ? (Guide rapide)', 'First time on iPhone? (Quick setup)')}</summary>
          <ol className="remote-setup-steps small muted">
            <li>
              <span>{t('Installe Tailscale sur l’iPhone et connecte-toi au même compte.', 'Install Tailscale on the iPhone and sign in with the same account.')}</span>
              {' '}
              <button type="button" className="btn small" disabled={busy} onClick={() => runTailscale('install-iphone')}>
                {t('App Store Tailscale', 'Tailscale App Store')}
              </button>
            </li>
            <li>
              <span>{t('Installe l’app Apex sur ton iPhone via TestFlight (scanne avec l’appareil photo ou ouvre le lien) :', 'Install the Apex iPhone app via TestFlight (scan with your iPhone camera or open the link):')}</span>
              <div className="remote-testflight-row">
                <Qr rows={TESTFLIGHT_QR} className="remote-qr-sm" label={t('QR code TestFlight pour installer Apex sur iPhone', 'TestFlight QR code to install Apex on iPhone')} />
                <div className="remote-testflight-actions">
                  <code className="mono">{TESTFLIGHT_LABEL}</code>
                  <div className="remote-cmd-row">
                    <button type="button" className="btn small primary" onClick={openTestFlight}>
                      {t('Ouvrir TestFlight', 'Open TestFlight')} ↗
                    </button>
                    <button type="button" className="btn small" onClick={copyTestFlightUrl}>
                      {copiedLink ? t('Copié', 'Copied') : t('Copier le lien', 'Copy link')}
                    </button>
                  </div>
                </div>
              </div>
            </li>
            <li>{t('Ouvre Apex sur l’iPhone, clique « Connecter un iPhone » ci-dessus et scanne le QR code d’appairage.', 'Open Apex on the iPhone, click “Connect an iPhone” above, and scan the pairing QR code.')}</li>
          </ol>
        </details>
      )}
      <div className="field-row">
        <span className="small">{t('Notifications :', 'Notifications:')} {view.pushConfigured ? t('clé APNs configurée', 'APNs key set') : t('clé APNs à ajouter', 'APNs key missing')}</span><span className="spacer" />
        <button type="button" className="btn small" disabled={busy} onClick={() => void run(remoteApi.chooseApnsKey())}>{view.pushConfigured ? t('Remplacer la clé…', 'Replace key…') : t('Choisir le fichier .p8…', 'Choose the .p8 file…')}</button>
      </div>
      <div className="field-row"><span className="muted small">{view.dictation ? t('Dictée : transcrite sur ce Mac (whisper).', 'Dictation: transcribed on this Mac.') : t('Dictée : moteur whisper absent.', 'Dictation: whisper engine missing.')}</span></div>
    </>}

    {view.devices.length > 0 && (
      <ul className="remote-devices">
        {view.devices.map(d => (
          <li key={d.id} className="field-row">
            <span>{d.name}</span>
            <span className="muted small">{t('appairé le', 'paired')} {new Date(d.pairedAt).toLocaleDateString(dateLocale(language))}{d.lastSeenAt ? ` · ${t('vu', 'seen')} ${new Date(d.lastSeenAt).toLocaleString(dateLocale(language))}` : ''} · {t('nœud', 'node')} <span className="mono">{d.nodeId.slice(0, 8)}</span></span>
            <span className="spacer" />
            <button type="button" className="btn small" onClick={() => void run(remoteApi.revoke(d.id))}>{t('Révoquer', 'Revoke')}</button>
          </li>
        ))}
      </ul>
    )}
    {(on || view.devices.length > 1) && (
      <div className="field-row">
        <span className="spacer" />
        {view.devices.length > 1 && <button type="button" className="btn small" disabled={busy} onClick={() => void run(remoteApi.revokeAll())}>{t('Tout révoquer', 'Revoke all')}</button>}
        {on && <button type="button" className="btn small" disabled={busy} onClick={() => { if (window.confirm(t('Nouvelle clé du Mac : tous les iPhone devront être appairés à nouveau. Continuer ?', 'New Mac key: every iPhone must pair again. Continue?'))) void run(remoteApi.reset()) }}>{t('Réinitialiser l’accès', 'Reset access')}</button>}
      </div>
    )}
    <div className="muted small">{t('Connexion chiffrée et épinglée sur la clé de ce Mac, appareils appairés seulement, Face ID pour envoyer et pour les actions sensibles. Les comptes et leurs identifiants restent sur le Mac.', 'Encrypted connection pinned to this Mac’s key, paired devices only, Face ID to send and for sensitive actions. Accounts and their credentials stay on the Mac.')}</div>
  </>

  return embedded ? <div className="remote-panel remote-panel-embedded" data-jarvis="never">{content}</div> : <section className="security remote-panel" data-jarvis="never">{content}</section>
}
