// Jarvis button, bar and settings (spec 5.12). No infinite animation; reduced motion respected by CSS.
import { useEffect, useState } from 'react'
import type { JarvisPrefs, JarvisStatus } from '../../../shared/jarvis/types'
import { useI18n } from '../i18n'
import { jarvisApi, jarvisRunner, toggleJarvis } from '../jarvis'
import { registryDescription } from '../jarvis/registry'
import { setJarvis, useJarvis } from '../jarvis/state'
import { openSettings, revealConversation, toast } from '../store'
import { errorText, ToggleRow } from './ui'
import './jarvis.css'

const STATUS_LABEL: Record<JarvisStatus, [string, string]> = {
  off: ['Jarvis coupé', 'Jarvis off'], starting: ['Jarvis démarre…', 'Jarvis starting…'], listening: ['Jarvis écoute', 'Jarvis listening'],
  heard: ['Jarvis a entendu', 'Jarvis heard you'], speaking: ['Jarvis parle', 'Jarvis speaking'], paused: ['Jarvis en pause : clique pour reprendre', 'Jarvis paused: click to resume'],
  call: ['Appel en cours : micro libéré', 'Call in progress: microphone released'], standby: ['Jarvis en veille', 'Jarvis on standby'], error: ['Jarvis : erreur', 'Jarvis: error']
}
const ANNOUNCE_KEYS = [
  ['done', 'Réponse terminée', 'Response finished'], ['waiting', 'Attend ton accord ou une réponse', 'Needs you'],
  ['error', 'Erreur', 'Error'], ['limit', 'Limite du compte', 'Account limit'], ['merged', 'PR mergée', 'PR merged']
] as const

export function JarvisButton() {
  const { t } = useI18n(), view = useJarvis(s => s.view)
  if (!jarvisApi()) return null
  const status = view?.status ?? 'off', label = t(...STATUS_LABEL[status])
  const title = status === 'error' && view?.error ? `${label}. ${view.error.message}` : status === 'call' && view?.micBusyApps?.length ? `${label} (${view.micBusyApps.join(', ')})` : `${label} (⌥⌘J)`
  return (
    <button type="button" className={`btn small jarvis-toggle jarvis-${status}`} aria-pressed={status !== 'off'} title={title} aria-label={label}
      onClick={() => void toggleJarvis()} onContextMenu={e => { e.preventDefault(); openSettings('modules', 'jarvis') }}>
      <span className="jarvis-dot" aria-hidden="true" />Jarvis
    </button>
  )
}

function Countdown({ deadline }: { deadline: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), 250); return () => window.clearInterval(id) }, [])
  return <span className="jarvis-countdown">{Math.max(0, Math.ceil((deadline - now) / 1000))} s</span>
}

export function JarvisBar() {
  const { t } = useI18n(), runner = jarvisRunner()
  const caption = useJarvis(s => s.caption), card = useJarvis(s => s.card), choice = useJarvis(s => s.choice), digest = useJarvis(s => s.digest), view = useJarvis(s => s.view)
  if (!runner || (!caption && !card && !choice && !digest?.length && view?.status !== 'error')) return null
  return (
    <div className="jarvis-bar" role="status" aria-live="polite">
      {view?.status === 'error' && view.error && <div className="jarvis-error">{view.error.message}</div>}
      {caption && !card && <div className="jarvis-caption">{caption.text}</div>}
      {card && (
        <div className="jarvis-card">
          <div className="jarvis-card-target">{card.card.target.kind === 'session' ? card.card.target.title : card.card.target.label}</div>
          {(card.card.labels.length > 0 || card.card.notes.length > 0) && <div className="jarvis-card-settings">{[...card.card.labels, ...card.card.notes].join(' · ')}</div>}
          {card.card.message && <div className="jarvis-card-text">{card.card.message}</div>}
          <div className="jarvis-card-actions">
            {card.deadline !== null && !card.dispatched && <Countdown deadline={card.deadline} />}
            {card.askedConfirm && <span className="muted small">{t('Dis « oui » pour envoyer', 'Say “oui” to send')}</span>}
            <button type="button" className="btn small" disabled={card.dispatched} onClick={() => runner.cancelCard(true)}>{t('Annuler', 'Cancel')}</button>
            <button type="button" className="btn small" disabled={card.dispatched} onClick={() => void runner.editCard()}>{t('Modifier', 'Edit')}</button>
            <button type="button" className="btn small primary" disabled={card.dispatched} onClick={() => void runner.dispatch(card.id)}>{t('Envoyer', 'Send')}</button>
          </div>
        </div>
      )}
      {choice && <div className="jarvis-choices">{choice.choice.options.map((o, i) => <button type="button" key={o.id} className="btn small" onClick={() => void runner.receive({ kind: 'utterance', id: `chip-${i}`, text: ['la première', 'la deuxième', 'la troisième'][i] ?? 'la dernière', context: { ...choice.context, wake: true } })}>{o.label}</button>)}</div>}
      {digest && digest.length > 0 && <ol className="jarvis-digest">{digest.map(row => <li key={row.sessionId}><button type="button" className="linklike" onClick={() => { setJarvis({ digest: undefined }); void revealConversation(row.sessionId).catch(e => toast(errorText(e))) }}>{row.title}</button>{row.summary && <span className="muted small"> : {row.summary}</span>}</li>)}<li className="jarvis-digest-close"><button type="button" className="btn small" onClick={() => setJarvis({ digest: undefined })}>{t('Fermer', 'Close')}</button></li></ol>}
    </div>
  )
}

export function JarvisSettings({ embedded = false }: { embedded?: boolean } = {}) {
  const { t } = useI18n(), view = useJarvis(s => s.view), api = jarvisApi()
  const [busy, setBusy] = useState(false)
  if (!api || !view) return null
  const { prefs, install } = view
  const act = (task: Promise<unknown>) => {
    setBusy(true)
    void task.then(next => { if (next && typeof next === 'object' && 'status' in next) setJarvis({ view: next as typeof view }) }).catch(e => toast(errorText(e))).finally(() => setBusy(false))
  }
  const save = (patch: Partial<JarvisPrefs>) => act(api.setPrefs(patch))
  const installing = install.state === 'downloading' || install.state === 'verifying'
  const percent = install.total ? Math.round(100 * (install.bytes ?? 0) / install.total) : 0

  const body = <>
    {!embedded && <h3>Jarvis</h3>}
    <p className="muted small">{t('Le son reste sur ce Mac. Tes demandes transcrites et les titres et dossiers des conversations sont envoyés à ton compte Claude pour être compris.', 'Audio stays on this Mac. Your transcribed requests and conversation titles and folders are sent to your Claude account for understanding.')}</p>
    <ToggleRow small checked={view.status !== 'off'} disabled={busy} onChange={() => void toggleJarvis()}>{t('Écoute active (état gardé au prochain lancement)', 'Listening on (state kept at next launch)')}</ToggleRow>
    <ToggleRow small checked={prefs.listenContinuously} disabled={busy} onChange={v => save({ listenContinuously: v })}>{t('Écouter mes demandes sans dire « Jarvis »', 'Listen for requests without saying “Jarvis”')}</ToggleRow>
    <div className="field-row"><strong className="small">{t('Moteur vocal', 'Speech engine')}</strong><span className="spacer" />
      <select className="field" value={prefs.engine} disabled={busy} onChange={e => save({ engine: e.target.value as JarvisPrefs['engine'] })}><option value="parakeet">Parakeet (NVIDIA, {t('sur ce Mac', 'on this Mac')})</option><option value="apple">Apple ({t('intégré', 'built in')})</option></select></div>
    <p className="muted small">{t('Actif', 'Active')} : {view.engine === 'parakeet' ? 'Parakeet' : 'Apple'}{view.engineReason ? ` (${view.engineReason})` : ''}. {t('La reconnaissance vocale se fait sur ce Mac.', 'Speech recognition runs on this Mac.')}</p>
    <div className="field-row">
      {!view.modelsInstalled && !installing && <button type="button" className="btn small" disabled={busy} onClick={() => act(api.installModels())}>{t('Télécharger le moteur vocal (environ 0,7 Go)', 'Download the speech engine (about 0.7 GB)')}</button>}
      {installing && <><span className="small">{install.state === 'verifying' ? t('Vérification…', 'Verifying…') : `${t('Téléchargement', 'Downloading')} ${percent} %`}</span><button type="button" className="btn small" onClick={() => act(api.cancelInstall())}>{t('Annuler', 'Cancel')}</button></>}
      {view.modelsInstalled && install.state !== 'downloading' && <button type="button" className="btn small" disabled={busy} onClick={() => act(api.deleteModels())}>{t('Supprimer le moteur téléchargé', 'Delete the downloaded engine')}</button>}
      {install.state === 'failed' && <span className="small error-text">{install.error}</span>}
    </div>
    <div className="field-row"><span className="small">{t('Fenêtre de suite (s)', 'Follow-up window (s)')}</span><span className="spacer" /><input className="field" type="number" min={4} max={20} value={prefs.followUpSeconds} disabled={busy} onChange={e => save({ followUpSeconds: Number(e.target.value) })} /></div>
    <div className="field-row"><span className="small">{t('Accusé de réception', 'Acknowledgement')}</span><span className="spacer" /><select className="field" value={prefs.ack} disabled={busy} onChange={e => save({ ack: e.target.value as JarvisPrefs['ack'] })}><option value="ok">« OK »</option><option value="sound">{t('Son', 'Sound')}</option><option value="silent">{t('Silencieux', 'Silent')}</option></select></div>
    <div className="field-row"><span className="small">{t('Compte à rebours avant envoi', 'Countdown before sending')}</span><span className="spacer" /><select className="field" value={prefs.countdownSeconds} disabled={busy} onChange={e => save({ countdownSeconds: Number(e.target.value) as 0 | 3 | 5 })}><option value={0}>0 s</option><option value={3}>3 s</option><option value={5}>5 s</option></select></div>
    <fieldset className="jarvis-announce"><legend className="small">{t('Annonces', 'Announcements')}</legend>{ANNOUNCE_KEYS.map(([key, fr, en]) => <ToggleRow key={key} small checked={prefs.announce[key]} disabled={busy} onChange={v => save({ announce: { ...prefs.announce, [key]: v } })}>{t(fr, en)}</ToggleRow>)}</fieldset>
    <ToggleRow small checked={prefs.pauseDuringCalls} disabled={busy} onChange={v => save({ pauseDuringCalls: v })}>{t('Couper l’écoute pendant les appels', 'Stop listening during calls')}</ToggleRow>
    <p className="muted small">{view.naturalVoiceInstalled ? t('Voix naturelle locale détectée : Supertonic 3 (Supertone, adaptation FluidInference, licence OpenRAIL-M).', 'Local natural voice detected: Supertonic 3 (Supertone, adapted by FluidInference, OpenRAIL-M licence).') : t('Voix système. Télécharge la voix naturelle française pour une voix plus fluide.', 'System voice. Download the natural French voice for more natural speech.')}{view.model === 'unavailable' ? ` ${t('Résumés simplifiés (Apple Intelligence indisponible).', 'Simplified summaries (Apple Intelligence unavailable).')}` : ''}</p>
    {!view.naturalVoiceInstalled && <button type="button" className="btn small" disabled={busy || installing} onClick={() => act(api.installVoice())}>{t('Télécharger la voix naturelle (environ 170 Mo)', 'Download the natural voice (about 170 MB)')}</button>}
    <div className="field-row"><button type="button" className="btn small" disabled={busy || view.status === 'off'} onClick={() => void api.testVoice().catch(e => toast(errorText(e)))}>{t('Tester la voix', 'Test the voice')}</button></div>
    <details><summary className="small">{t('Ce que Jarvis comprend', 'What Jarvis understands')}</summary><ul className="small jarvis-registry">{registryDescription().map(e => <li key={e.id}><strong>{e.label}</strong> : « {e.examples.join(' », « ')} »{e.tier === 'countdown' ? ` (${t('avec compte à rebours', 'with countdown')})` : ''}</li>)}</ul><p className="muted small">{t('Jamais à la voix : supprimer, comptes et clés API, resets, mise à jour, iPhone, wallet, autoriser une permission.', 'Never by voice: delete, accounts and API keys, resets, update, iPhone, wallet, approving a permission.')}</p></details>
  </>
  return embedded ? <div className="jarvis-settings jarvis-settings-embedded" id="jarvis-settings">{body}</div> : <section className="security jarvis-settings" id="jarvis-settings">{body}</section>
}
