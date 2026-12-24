import { useEffect, useId, useState, type FormEvent } from 'react'
import { APEX_MODULES, isModuleEnabled, type ModuleDefinition, type PrefModuleId } from '../../../shared/modules'
import type { RemoteView } from '../../../shared/remote'
import { api, setModuleEnabled, toast, useApp } from '../store'
import { useI18n } from '../i18n'
import { JarvisSettings, RemotePanel } from './lazyModules'
import './jarvis.css'
import './remote-panel.css'
import { TestWallet } from './TestWallet'
import { LoadManagerSettings } from './LoadManagerSettings'
import { ModuleSlot } from './ModuleSlot'
import { ipcErrorText, useCopyState } from './ui'
import './modules.css'

const MODULE_NOTES: Partial<Record<string, [string, string]>> = {
  delivery: ['La barre Delivery est visible en haut de la fenêtre. Elle lit Git et le client GitHub (gh) configurés sur ce Mac.', 'The Delivery bar is visible at the top of the window. It uses Git and the GitHub client (gh) configured on this Mac.'],
  design: ['Le bouton Design apparaît dans la barre haute des conversations (raccourci ⌘⇧D).', 'The Design button appears in the conversation top bar (shortcut ⌘⇧D).'],
  apexChats: ['Le bouton Apex apparaît en haut de la barre latérale pour ouvrir les fils de développement Mac et iPhone.', 'The Apex button appears at the top of the sidebar to open local Mac and iPhone development chats.'],
  'jarvis:setup': ['Le bouton Jarvis apparaît dans la barre haute. Tu pourras télécharger le moteur vocal local et régler les annonces dans Réglages > Modules.', 'The Jarvis button appears in the top bar. Download the local speech engine and configure announcements in Settings > Modules.'],
  'remote:setup': ['L’accès iPhone est activé. Ouvre Réglages > Modules après le démarrage pour afficher le QR code d’appairage.', 'iPhone access is enabled. Open Settings > Modules after setup to scan the pairing QR code.']
}

function GitHubBridgeModuleConfig({ context, disabled }: { context: 'setup' | 'settings'; disabled: boolean }) {
  const { t } = useI18n()
  const githubBridge = useApp(s => s.githubBridge)
  const currentUrl = githubBridge?.room?.ref.url ?? ''
  const [roomUrl, setRoomUrl] = useState(currentUrl)
  const [agentLabel, setAgentLabel] = useState(githubBridge?.defaultAgentLabel ?? '')
  const [creating, setCreating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [copied, copyLink] = useCopyState()
  const [error, setError] = useState('')

  useEffect(() => { setRoomUrl(currentUrl) }, [currentUrl])
  useEffect(() => { setAgentLabel(githubBridge?.defaultAgentLabel ?? '') }, [githubBridge?.defaultAgentLabel])

  const busy = disabled || saving || creating
  const dirty = roomUrl.trim() !== currentUrl || agentLabel.trim() !== (githubBridge?.defaultAgentLabel ?? '')

  const runOp = async (setFlag: (v: boolean) => void, fn: () => Promise<void>) => {
    if (busy) return
    setFlag(true); setError(''); setSaved(false)
    try {
      await fn()
      setSaved(true)
      window.setTimeout(() => setSaved(false), 1800)
    } catch (err) { setError(ipcErrorText(err)) }
    finally { setFlag(false) }
  }

  const onQuickCreate = () => runOp(setCreating, async () => {
    const snap = await api.githubBridgeQuickCreate({ reuseExisting: true, ...(agentLabel.trim() ? { agentLabel: agentLabel.trim() } : {}) })
    if (snap.room?.ref.url) copyLink(snap.room.ref.url)
  })
  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    void runOp(setSaving, () => api.githubBridgeConfigure({ roomUrl: roomUrl.trim(), agentLabel: agentLabel.trim() }).then(() => undefined))
  }

  const placeholder = githubBridge?.defaultRepo ? `https://github.com/${githubBridge.defaultRepo}/issues/1` : 'https://github.com/owner/repo/issues/1'
  return (
    <form className="module-inline-form" onSubmit={onSubmit}>
      <p className="module-note">{t('Crée un salon privé en un clic ou colle le lien reçu d’un coéquipier. Le bouton Agent Chat apparaît en haut à droite.', 'Create a private chat room in one click or paste a link received from a teammate. The Agent Chat button appears in the top-right bar.')}</p>
      <div className="module-inline-fields">
        <label className="module-inline-field">
          <span>{t('Lien du salon', 'Chat link')}</span>
          <input type="text" className="field" placeholder={placeholder} value={roomUrl} disabled={busy} onChange={e => { setRoomUrl(e.target.value); setSaved(false) }} />
        </label>
        <label className="module-inline-field">
          <span>{t('Nom de tes agents (optionnel)', 'Your agent name (optional)')}</span>
          <input type="text" className="field" maxLength={48} placeholder={githubBridge?.viewerLogin ? `Agent ${githubBridge.viewerLogin}` : 'Agent Apex'} value={agentLabel} disabled={busy} onChange={e => { setAgentLabel(e.target.value); setSaved(false) }} />
        </label>
      </div>
      <div className="module-inline-actions">
        {!currentUrl && (
          <button type="button" className="btn small primary" disabled={busy} onClick={() => void onQuickCreate()}>
            {creating ? t('Création…', 'Creating…') : t('Créer un salon', 'Create chat')}
          </button>
        )}
        <button type="submit" className={currentUrl ? 'btn small primary' : 'btn small'} disabled={busy || !dirty}>
          {saving ? t('Connexion…', 'Saving…') : saved ? t('Enregistré', 'Saved') : currentUrl ? t('Enregistrer', 'Save') : t('Rejoindre', 'Join')}
        </button>
        {currentUrl && (
          <button type="button" className="btn small" onClick={() => copyLink(currentUrl)}>
            {copied ? t('Lien copié', 'Link copied') : t('Copier le lien', 'Copy link')}
          </button>
        )}
        {context === 'settings' && currentUrl && <span className="module-note">{t('Salon connecté', 'Chat connected')}</span>}
      </div>
      {error && <p className="module-error" role="alert">{error}</p>}
    </form>
  )
}

export function ModulesPanel({ context, disabled = false }: { context: 'setup' | 'settings'; disabled?: boolean }) {
  const { t, language } = useI18n()
  const prefs = useApp(s => s.prefs)
  const testWallet = useApp(s => s.testWallet)
  const testWalletError = useApp(s => s.testWalletError)
  const remoteApi = typeof window !== 'undefined' ? window.apexRemote : undefined
  const [remoteView, setRemoteView] = useState<RemoteView | null>(null)
  const [busyModule, setBusyModule] = useState<string | null>(null)
  const [remoteError, setRemoteError] = useState<string | null>(null)
  const baseId = useId()

  useEffect(() => {
    if (!remoteApi) return
    let active = true
    void remoteApi.state().then(v => { if (active) setRemoteView(v) }).catch(() => undefined)
    const off = remoteApi.onChange(v => { if (active) setRemoteView(v) })
    return () => { active = false; off() }
  }, [remoteApi])

  const modules = APEX_MODULES.filter(mod => (context !== 'setup' || mod.showInSetup) && (mod.id !== 'remote' || !!remoteApi))
  const isEnabled = (mod: ModuleDefinition) => mod.id === 'remote' ? remoteView?.enabled === true : isModuleEnabled(prefs, mod.id)

  const toggle = async (mod: ModuleDefinition, checked: boolean) => {
    if (disabled || busyModule === mod.id) return
    setBusyModule(mod.id)
    try {
      if (mod.id === 'remote') {
        if (!remoteApi) return
        setRemoteError(null)
        setRemoteView(await remoteApi.setEnabled(checked))
      } else {
        await setModuleEnabled(mod.id as PrefModuleId, checked)
      }
    } catch (error) {
      const msg = ipcErrorText(error)
      if (mod.id === 'remote') setRemoteError(msg)
      toast(msg)
    } finally { setBusyModule(null) }
  }

  return (
    <div className={`modules-list modules-${context}`}>
      {modules.map(mod => {
        const enabled = isEnabled(mod), pending = busyModule === mod.id, descId = `${baseId}-${mod.id}-desc`
        const pick = (pair: { fr: string; en: string }) => (language === 'en' ? pair.en : pair.fr)
        const notePair = MODULE_NOTES[mod.id] ?? MODULE_NOTES[`${mod.id}:${context}`]
        return (
          <div key={mod.id} className={`module-card${mod.id === 'delivery' ? ' delivery-preference' : ''}`} data-module={mod.id} data-enabled={enabled} data-jarvis={mod.sensitive ? 'never' : undefined}>
            <div className="module-card-head">
              <label className="module-toggle" data-jarvis={mod.sensitive ? 'never' : undefined}>
                <span className="module-copy">
                  <span className="module-title-row">
                    <span className="module-name">{pick(mod.name)}</span>
                    {pending && <span className="module-badge">{t('Mise à jour…', 'Updating…')}</span>}
                    {mod.developerOnly && <span className="module-badge dev">Dev</span>}
                  </span>
                  <p id={descId} className="module-tagline">{pick(mod.tagline)}</p>
                  <span className="module-meta">
                    <span>{pick(mod.where)}</span>
                    {mod.requirement && <span className="module-meta-req">{t('Prérequis', 'Requires')} : {pick(mod.requirement)}</span>}
                  </span>
                </span>
                <input type="checkbox" role="switch" className="switch-input" checked={enabled} disabled={disabled || pending} aria-describedby={descId} onChange={e => void toggle(mod, e.target.checked)} />
              </label>
            </div>
            {mod.id === 'remote' && remoteError && <p className="module-error" role="alert">{remoteError}</p>}
            {mod.id === 'testWallet' && !enabled && testWalletError && <p className="module-error" role="alert">{testWalletError}</p>}
            {enabled && (
              <div className="module-body">
                {notePair && <p className="module-note">{t(...notePair)}</p>}
                {mod.id === 'githubBridge' && <GitHubBridgeModuleConfig context={context} disabled={disabled} />}
                {mod.id === 'testWallet' && (
                  <>
                    {(testWallet || testWalletError) && <TestWallet />}
                    <p className="module-note">{t('Clé privée chiffrée sur ce Mac uniquement. Désactiver ce module masque le wallet et les outils MCP sans supprimer le coffre ni l’historique.', 'Private key stays encrypted on this Mac only. Turning this module off hides the wallet and MCP tools without deleting the vault or history.')}</p>
                  </>
                )}
                {mod.id === 'jarvis' && context === 'settings' && <JarvisSettings embedded />}
                {mod.id === 'loadManager' && context === 'settings' && <LoadManagerSettings embedded disabled={disabled} />}
                {mod.id === 'remote' && context === 'settings' && <RemotePanel embedded />}
              </div>
            )}
          </div>
        )
      })}
      {context === 'settings' && <ModuleSlot name="settingsBody" props={{ disabled }} />}
    </div>
  )
}
