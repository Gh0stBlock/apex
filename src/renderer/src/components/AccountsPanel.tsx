import { useEffect, useRef, useState } from 'react'
import { CORE_CONFIG } from '../../../core/config'
import { permissionModesFor, providerMode } from '../../../shared/accountModels'
import { ANTIGRAVITY_HELP, ANTIGRAVITY_REMOTE } from '../../../shared/antigravity'
import { ABLITERATION_CONSOLE } from '../../../shared/abliteration'
import { GROK_CONSOLE, GROK_HELP } from '../../../shared/grok'
import { ACCOUNT_COLORS, sameAccountColor } from '../../../shared/accountColors'
import { accountScopedWindows, accountUsageWindows } from '../../../shared/accountUsage'
import { EXPERIENTIAL_KEYS } from '../../../shared/experiential'
import { GUARDED_GROUPS } from '../../../shared/guard'
import { accountSetupIdentity, type AccountLocalTools, type AccountSetupCheck, type SetupSnapshot } from '../../../shared/onboarding'
import type { PublicUpdateStatus } from '../../../shared/telemetry'
import {
  currentUtilization, isApiAccount, providerOf, PROVIDER_LABELS, PROVIDER_NAMES,
  type Account, type PermissionMode, type Provider
} from '../../../shared/types'
import { useI18n } from '../i18n'
import { api, openAccounts, openSetup, toast, useApp, type SettingsTab } from '../store'
import { clockTime, isLimited, percent, relative } from '../util'
import { AbliterationBilling } from './AbliterationBilling'
import { AbliterationKeyEditor, AbliterationKeyInput } from './AbliterationKeyEditor'
import { AccountList } from './AccountList'
import { AccountToolsView } from './AccountToolsView'
import { AppearanceSettings } from './AppearanceSettings'
import { Badge, providerLogos, UsageBar } from './Badge'
import { ExperientialBilling } from './ExperientialBilling'
import { IconX } from './icons'
import { ModulesPanel } from './ModulesPanel'
import { PasswordVaultPanel } from './PasswordVaultPanel'
import { PrivacySettings } from './PrivacySettings'
import { ResetCreditsSection } from './ResetCredits'
import { AccountLoginHelp } from './SetupExtras'
import { errorText, ToggleRow } from './ui'
import './settings-tabs.css'

const run = (p: Promise<unknown> | undefined) => Promise.resolve(p).then(() => undefined, e => toast(errorText(e)))

const resetCountdown = (resetsAt: number, now: number, day: string): string => {
  const min = Math.ceil(Math.max(0, resetsAt * 1000 - now) / 60000), h = Math.floor(min / 60)
  return h >= 24 ? `${Math.floor(h / 24)}${day} ${h % 24}h` : h ? `${h}h ${min % 60}m` : `${min}m`
}

const PROVIDER_TABS: { id: Provider; color: string; label: string; logo?: string; helpUrl?: string; helpLabel?: [string, string] }[] = [
  { id: 'claude', color: ACCOUNT_COLORS[0], label: 'Anthropic · Claude', logo: providerLogos.claude },
  { id: 'codex', color: '#4B9485', label: 'OpenAI · ChatGPT', logo: providerLogos.codex },
  { id: 'antigravity', color: ACCOUNT_COLORS[2], label: 'Google · Antigravity', logo: providerLogos.antigravity, helpUrl: ANTIGRAVITY_HELP, helpLabel: ['Aide Antigravity', 'Antigravity help'] },
  { id: 'grok', color: '#4E5D6C', label: 'xAI · Grok', logo: providerLogos.grok, helpUrl: GROK_HELP, helpLabel: ['Aide Grok', 'Grok help'] },
  { id: 'abliteration', color: ACCOUNT_COLORS[5], label: 'Abliteration · API', helpUrl: ABLITERATION_CONSOLE, helpLabel: ['Créer ma clé dans Abliteration', 'Create my key in Abliteration'] },
  { id: 'experiential', color: ACCOUNT_COLORS[1], label: 'Experiential · API', helpUrl: EXPERIENTIAL_KEYS, helpLabel: ['Mes clés Experiential', 'My Experiential keys'] },
  { id: 'grok-api', color: '#64748B', label: 'xAI · Grok API', logo: providerLogos['grok-api'], helpUrl: GROK_CONSOLE, helpLabel: ['Créer ma clé dans xAI Console', 'Create my key in xAI Console'] }
]

function AccountColors({ value, onChange, disabled }: { value: string; onChange: (color: string) => void; disabled?: boolean }) {
  const { t } = useI18n()
  return (
    <span className="colors" role="group" aria-label={t('Couleur du compte', 'Account color')}>
      {ACCOUNT_COLORS.map(c => {
        const on = sameAccountColor(c, value)
        return <button type="button" key={c} className={`color${on ? ' on' : ''}`} style={{ background: c }} aria-pressed={on} aria-label={c} title={c} disabled={disabled} onClick={() => { if (!on) onChange(c) }} />
      })}
    </span>
  )
}

function AccountCard({ a, isDefault, now, check, localInfo, onInspect, onSelectCloud }: {
  a: Account; isDefault: boolean; now: number; check?: AccountSetupCheck; localInfo?: AccountLocalTools
  onInspect: () => Promise<void>; onSelectCloud: () => Promise<void>
}) {
  const { t, language } = useI18n()
  const [busy, setBusy] = useState(false)
  const [optionsOpen, setOptionsOpen] = useState(false)
  const limited = isLimited(a), prov = providerOf(a), codex = prov === 'codex', google = prov === 'antigravity', grok = prov === 'grok', grokApi = prov === 'grok-api', apiAccount = isApiAccount(a)
  const company = grok || grokApi ? 'xAI' : google ? 'Google' : apiAccount ? PROVIDER_LABELS[prov] : codex ? 'OpenAI' : 'Anthropic'
  const product = grok ? 'Grok' : grokApi ? 'Grok API' : google ? 'Antigravity' : apiAccount ? 'API' : codex ? 'ChatGPT' : 'Claude'
  const plan = a.subscriptionType?.replace(/^(?:Claude|ChatGPT)\s+/i, '').replace(/^./, c => c.toUpperCase())
  const windows = accountUsageWindows(a, now)
  const act = async (p: () => Promise<unknown>) => { setBusy(true); await run(p()); setBusy(false) }

  return (
    <div className="account-card" role="group" data-provider={prov} aria-label={`${PROVIDER_NAMES[prov]} · ${a.label}`}>
      <div className="account-card-head">
        <Badge account={a} size={32} dim={!a.loggedIn} />
        <div className="account-identity">
          <div className="account-provider-line"><strong className="account-company">{company}</strong><span>{product}</span></div>
          <h4 className="account-display-name">{a.label}</h4>
          <div className="account-email">
            {a.loggedIn
              ? apiAccount ? t('Clé API vérifiée', 'Verified API key') : a.email ?? (google ? t('Compte Google connecté', 'Google account connected') : grok ? t('Compte Grok connecté', 'Grok account connected') : undefined)
              : a.loginPending ? t('Connexion en cours…', 'Signing in…') : t('Non connecté')}
          </div>
        </div>
        {plan && <span className="account-plan">{plan}</span>}
      </div>

      {a.loggedIn && apiAccount && (a.provider === 'experiential' ? <ExperientialBilling account={a} /> : <AbliterationBilling account={a} now={now} />)}
      {a.loggedIn && !apiAccount && !grok && (
        <div className="account-quota" title={a.usage ? `${t('Mis à jour', 'Updated')} ${relative(a.usage.updatedAt)}` : t('Lecture en cours…')}>
          {google && <span className="muted small">{t('Quota Gemini utilisé', 'Gemini quota used')}</span>}
          {windows.map(w => {
            const val = currentUtilization(w.utilization === undefined ? undefined : { utilization: w.utilization, resetsAt: w.resetsAt ?? 0 })
            const displayed = google && val !== undefined ? `${new Intl.NumberFormat(language, { maximumFractionDigits: 2 }).format(val * 100)} %` : percent(val)
            const hasReset = Number.isFinite(w.resetsAt) && !!w.resetsAt && w.resetsAt > 0
            const resetText = hasReset && w.resetsAt! * 1000 <= now ? t('remis à zéro') : w.resetsAt ? `${t('reprise', 'resets')} ${clockTime(w.resetsAt)}` : ''
            return (
              <div className="usage-row" key={w.key} title={resetText} role="group" aria-label={`${t(w.label)} : ${displayed}${resetText ? `, ${resetText}` : ''}`}>
                <span className="usage-label" title={t(w.label)}>{w.label === '5 heures' ? '5 h' : w.label === '7 jours' ? t('7 j', '7 d') : t(w.label)}</span>
                <UsageBar value={val} />
                <span className="usage-num">{displayed}</span>
                <span className="usage-reset" title={resetText}>{hasReset ? resetCountdown(w.resetsAt!, now, t('j', 'd')) : ''}</span>
              </div>
            )
          })}
          {accountScopedWindows(a, now).map(limit => {
            const resetText = `${t('reprise', 'resets')} ${clockTime(limit.resetsAt)}`
            const share = limit.sharePercent ? t(`jusqu’à ${limit.sharePercent} % de la limite hebdomadaire`, `up to ${limit.sharePercent}% of the weekly limit`) : ''
            return (
              <div className="usage-row usage-row-scoped" key={`scoped-${limit.label}`} title={[share, resetText].filter(Boolean).join(' · ')} role="group" aria-label={`${limit.label} : ${percent(limit.utilization)}${share ? `, ${share}` : ''}, ${resetText}`}>
                <span className="usage-label" title={limit.label}>{limit.label}</span>
                <UsageBar value={limit.utilization} />
                <span className="usage-num">{percent(limit.utilization)}</span>
                <span className="usage-reset" title={resetText}>{resetCountdown(limit.resetsAt, now, t('j', 'd'))}</span>
              </div>
            )
          })}
          {!a.usage && <span className="muted small">{t('Lecture en cours…')}</span>}
          {a.usage && !windows.length && <span className="muted small">{t('Limites non disponibles', 'Usage limits unavailable')}</span>}
          {limited && <span className="limit-text small">{t('à sa limite')}</span>}
        </div>
      )}
      {a.loggedIn && !apiAccount && !google && !grok && <ResetCreditsSection account={a} />}
      {a.loggedIn && !apiAccount && <AccountToolsView mode="drawer" account={a} check={check} localInfo={localInfo} onInspect={onInspect} onSelectCloud={onSelectCloud} />}
      {a.error && <div className="notice error">{a.error}</div>}
      <AccountLoginHelp account={a} />

      <div className="account-actions">
        <label className="radio">
          <input type="radio" checked={isDefault} onChange={() => void run(api.setPrefs({ defaultAccountId: a.id }))} disabled={!a.loggedIn} />
          {t('Par défaut')}
        </label>
        <span className="spacer" />
        {!apiAccount && !a.loggedIn && (
          <button type="button" className="btn small primary account-reconnect" disabled={busy || a.loginPending} onClick={() => void act(() => api.loginAccount(a.id))}>
            {a.loginPending ? t('Connexion en cours…', 'Signing in…') : a.email ? t('Se reconnecter', 'Reconnect') : google ? t('Se connecter avec Google', 'Sign in with Google') : grok ? t('Se connecter avec Grok', 'Sign in with Grok') : codex ? t('Se connecter avec ChatGPT', 'Sign in with ChatGPT') : t('Se connecter', 'Sign in')}
          </button>
        )}
        <button type="button" className="btn small" disabled={busy} onClick={() => void act(() => api.checkAccount(a.id))}>{t('Vérifier')}</button>
        <button type="button" className="btn small account-options-toggle" aria-expanded={optionsOpen} aria-controls={optionsOpen ? `account-options-${a.id}` : undefined} onClick={() => setOptionsOpen(v => !v)}>
          {t('Options', 'Options')} {optionsOpen ? '▴' : '▾'}
        </button>
      </div>
      {optionsOpen && (
        <div className="account-options" id={`account-options-${a.id}`}>
          <div className="field-row">
            <label className="account-edit-name">
              {t('Nom du compte', 'Account name')}
              <input className="field" defaultValue={a.label} onBlur={e => e.target.value !== a.label && void run(api.updateAccount(a.id, { label: e.target.value }))} />
            </label>
            <label className="account-edit-letter">
              {t('Lettre', 'Letter')}
              <input className="field letter" maxLength={1} defaultValue={a.letter} onBlur={e => e.target.value && e.target.value !== a.letter && void run(api.updateAccount(a.id, { letter: e.target.value }))} />
            </label>
          </div>
          <div className="account-color-field">
            <span>{t('Couleur', 'Color')}</span>
            <AccountColors value={a.color} disabled={busy} onChange={color => void run(api.updateAccount(a.id, { color }))} />
          </div>
          {a.loggedIn && prov === 'claude' && (
            <label className="account-cloud-label">
              {t('Environnement cloud', 'Cloud environment')}
              <input className="field mono" placeholder="env_…" defaultValue={a.cloudEnvId ?? ''} onBlur={e => e.target.value.trim() !== (a.cloudEnvId ?? '') && void run(api.updateAccount(a.id, { cloudEnvId: e.target.value }))} />
            </label>
          )}
          {a.kind === 'cli' && (
            <p className="muted small">
              {codex
                ? t('Connexion officielle ChatGPT déjà présente sur ce Mac.', 'Uses the official ChatGPT sign-in already on this Mac.')
                : t('Connexion partagée avec la commande claude de ce Mac, terminal compris : la reconnecter ici la reconnecte aussi là-bas.', 'Shared with the claude command on this Mac, terminal included: reconnecting here reconnects it there too.')}
            </p>
          )}
          {google && a.loggedIn && <button type="button" className="btn small" onClick={() => void run(api.openExternal(ANTIGRAVITY_REMOTE))}>{t('Ouvrir Google Remote Agents', 'Open Google Remote Agents')} ↗</button>}
          <div className="account-secondary-actions">
            {!apiAccount && a.loggedIn && (
              <button type="button" className="btn small" data-jarvis="never" disabled={busy || a.loginPending} onClick={() => void act(() => api.loginAccount(a.id))}>{t('Reconnecter', 'Reconnect')}</button>
            )}
            {a.kind === 'profile' && a.loggedIn && (
              <button type="button" className="btn small" data-jarvis="never" disabled={busy} onClick={() => void act(() => api.logoutAccount(a.id))}>{t('Déconnecter')}</button>
            )}
            <button
              type="button"
              className="btn small danger"
              data-jarvis="never"
              disabled={busy}
              onClick={() => {
                const msg = a.kind === 'cli'
                  ? `Retirer ${a.label} d’Apex ? Sa connexion dans le client officiel ${codex ? 'ChatGPT' : 'Claude'} reste active, rien n’est effacé.`
                  : google ? `Retirer ${a.label} d’Apex ? Les conversations sont conservées.`
                    : grok ? `Retirer ${a.label} d’Apex ? Apex le déconnecte et supprime son profil isolé. Les conversations restent.`
                      : apiAccount ? `Retirer ${a.label} et sa clé API de ce Mac ? Les conversations restent.`
                        : codex ? `Retirer ${a.label} ? Apex le déconnecte. Son historique Codex est conservé sur disque.`
                          : `Retirer ${a.label} ? Apex le déconnecte et supprime son profil. Les conversations restent.`
                if (window.confirm(language === 'en' ? `Remove ${a.label} from Apex? Its source app history is retained.` : msg)) void act(() => api.removeAccount(a.id))
              }}
            >
              {t('Retirer')}
            </button>
          </div>
          {apiAccount && <AbliterationKeyEditor accountId={a.id} provider={a.provider === 'experiential' ? 'experiential' : a.provider === 'grok-api' ? 'grok-api' : 'abliteration'} />}
        </div>
      )}
    </div>
  )
}

export function AccountsPanel() {
  const { t, language } = useI18n()
  const accounts = useApp(s => s.accounts) ?? []
  const prefs = useApp(s => s.prefs)
  const version = useApp(s => s.claudeVersion)
  const dataDir = useApp(s => s.dataDir)
  const rulesPath = useApp(s => s.commonRulesPath)
  const storeTab = useApp(s => s.settingsTab) ?? 'accounts'
  const focusId = useApp(s => s.settingsFocusId)
  const [activeTab, setActiveTab] = useState<SettingsTab>(storeTab)
  const [addOpen, setAddOpen] = useState(() => accounts.length === 0)
  const [label, setLabel] = useState('')
  const [letter, setLetter] = useState('')
  const [color, setColor] = useState<string>(ACCOUNT_COLORS[accounts.length % ACCOUNT_COLORS.length])
  const [adding, setAdding] = useState(false)
  const addPending = useRef(false)
  const [provider, setProvider] = useState<Provider>('claude')
  const [apiKey, setApiKey] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const [setupSnap, setSetupSnap] = useState<SetupSnapshot | null>(null)
  const [publicUpdate, setPublicUpdate] = useState<PublicUpdateStatus | null>(null)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  // Every change of the vault brings its new count; it is asked for only before the first one.
  const changedVaultCount = useApp(s => s.vaultRevision ? s.vaultCount : undefined)
  const [firstVaultCount, setFirstVaultCount] = useState<number | undefined>(undefined)
  const vaultCount = changedVaultCount ?? firstVaultCount

  useEffect(() => {
    if (changedVaultCount !== undefined || typeof api.vaultStatus !== 'function') return
    let live = true
    void api.vaultStatus().then(s => { if (live && s) setFirstVaultCount(s.count) }).catch(() => undefined)
    return () => { live = false }
  }, [])

  useEffect(() => { setActiveTab(storeTab) }, [storeTab])
  useEffect(() => {
    if (!focusId || activeTab !== 'modules') return
    const raf = window.requestAnimationFrame?.(() => {
      (document.querySelector(`[data-module="${focusId}"]`) ?? document.getElementById(`${focusId}-settings`))?.scrollIntoView?.({ block: 'start' })
    })
    return () => { if (raf) window.cancelAnimationFrame?.(raf) }
  }, [activeTab, focusId])

  const refreshTools = async () => {
    if (typeof api.setupState !== 'function') return
    try { setSetupSnap(await api.setupState(false)) } catch { /* Best-effort read of local tools and cached checks. */ }
  }

  useEffect(() => {
    void api.refreshUsage?.().catch(() => undefined)
    void refreshTools()
    if (typeof api.publicUpdateStatus === 'function') void api.publicUpdateStatus().then(s => { if (s) setPublicUpdate(s) }).catch(() => undefined)
    const tick = () => { if (!document.hidden) setNow(Date.now()) }
    const timer = window.setInterval(tick, 60_000)
    document.addEventListener('visibilitychange', tick)
    window.addEventListener('focus', tick)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', tick); window.removeEventListener('focus', tick) }
  }, [])

  const checkUpdatesNow = async () => {
    if (checkingUpdate || typeof api.checkPublicUpdates !== 'function') return
    setCheckingUpdate(true)
    try { const next = await api.checkPublicUpdates(); if (next) setPublicUpdate(next) }
    catch (error) { toast(errorText(error)) }
    finally { setCheckingUpdate(false) }
  }

  const add = async () => {
    if (addPending.current) return
    addPending.current = true
    setAdding(true)
    try {
      const name = label.trim() || (provider === 'codex' ? 'ChatGPT' : PROVIDER_LABELS[provider])
      await api.addAccount({ label: name, letter: letter || (provider === 'codex' ? 'C' : provider === 'grok' || provider === 'grok-api' ? 'X' : name[0]), color, provider, ...(isApiAccount({ provider }) ? { apiKey } : {}) })
      setLabel(''); setLetter(''); setApiKey('')
    } catch (e) { toast(errorText(e)) }
    finally { addPending.current = false; setAdding(false) }
  }

  const googleMode = providerMode('antigravity', prefs.antigravityDefaultMode ?? prefs.defaultMode)
  const tabs: { id: SettingsTab; label: string; count?: number }[] = [
    { id: 'accounts', label: t('Comptes', 'Accounts'), count: accounts.length },
    { id: 'vault', label: t('Coffre', 'Vault'), ...(vaultCount !== undefined ? { count: vaultCount } : {}) },
    { id: 'general', label: t('Général', 'General') },
    { id: 'modules', label: t('Modules', 'Modules') },
    { id: 'safety', label: t('Sécurité & Vie privée', 'Safety & Privacy') },
    { id: 'about', label: t('À propos', 'About') }
  ]
  const activeTabDef = PROVIDER_TABS.find(p => p.id === provider)
  const providerHint = (() => {
    if (provider === 'antigravity') {
      return accounts.some(a => a.provider === 'antigravity')
        ? t('Ce compte Google supplémentaire a sa propre connexion et son propre quota, utilisables en même temps que les autres. Dans le navigateur, choisis un autre compte Google que ceux déjà connectés.', 'This additional Google account has its own sign-in and quota, usable at the same time as the others. In the browser, pick a different Google account from those already connected.')
        : t('Le moteur officiel Antigravity ouvre la connexion Google et utilise le quota de ton abonnement pour les conversations dans Apex sur le Mac.', 'The official Antigravity engine opens Google sign-in and uses your subscription quota for conversations in Apex on this Mac.')
    }
    if (provider === 'grok') return t('Apex prépare le moteur officiel Grok si nécessaire, puis ouvre la connexion xAI dans ton navigateur (abonnement SuperGrok / X). Chaque compte ajouté garde son profil isolé.', 'Apex prepares the official Grok engine if needed, then opens xAI sign-in in your browser (SuperGrok / X subscription). Each added account keeps its own isolated profile.')
    if (provider === 'grok-api') return t('Colle ta clé xai-… depuis console.x.ai : Apex vérifie la clé et la liste des modèles sans génération facturée, puis conserve la clé chiffrée sur ce Mac.', 'Paste your xai-… key from console.x.ai: Apex checks the key and models without a billable generation, then keeps the key encrypted on this Mac.')
    if (provider === 'experiential') return t('Colle ta clé xpl_… : Apex vérifie les modèles, crédits et limites sans génération facturée, puis conserve la clé chiffrée sur ce Mac.', 'Paste your xpl_… key: Apex checks models, credits and limits without a billable generation, then keeps the key encrypted on this Mac.')
    if (provider === 'abliteration') return t('Crée une clé de projet ak_… dans la console Abliteration. Apex vérifie les modèles sans génération facturée et conserve la clé chiffrée sur ce Mac.', 'Create an ak_… project key in the Abliteration console. Apex checks models without a billable generation and keeps the key encrypted on this Mac.')
    if (provider === 'codex') return t('Apex prépare le moteur si nécessaire, puis ouvre la page officielle OpenAI dans le navigateur. Ton abonnement ChatGPT est utilisé, sans clé API. Chaque compte ajouté garde sa connexion séparée.', 'Apex prepares the engine if needed, then opens official OpenAI sign-in in your browser. Uses your ChatGPT subscription without an API key. Each account keeps its own sign-in.')
    return t('Apex prépare le moteur si nécessaire, puis ouvre la connexion officielle Claude dans le navigateur. Connecte-toi avec le compte voulu : Apex le vérifie automatiquement.', 'Apex prepares the engine if needed, then opens official Claude sign-in in your browser. Sign in with the account you want; Apex verifies it automatically.')
  })()

  return (
    <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && openAccounts(false)}>
      <div className="modal settings-modal" role="dialog" aria-label={t('Réglages', 'Settings')}>
        <div className="modal-head">
          <h2>{t('Réglages', 'Settings')}</h2>
          <button type="button" className="icon-button" onClick={() => openAccounts(false)} title={t('Fermer', 'Close')} aria-label={t('Fermer', 'Close')}><IconX /></button>
        </div>
        <div className="settings-shell">
          <nav className="settings-rail" role="tablist" aria-label={t('Catégories de réglages', 'Settings sections')}>
            {tabs.map(tab => (
              <button key={tab.id} type="button" role="tab" className="settings-nav-btn" data-settings-tab={tab.id} aria-selected={activeTab === tab.id} onClick={() => setActiveTab(tab.id)}>
                <span>{tab.label}</span>
                {tab.count !== undefined && <span className="settings-nav-count">{tab.count}</span>}
              </button>
            ))}
          </nav>

          <div className="settings-pane" role="tabpanel" data-active-tab={activeTab}>
            {activeTab === 'accounts' && (
              <>
                <div className="settings-pane-header"><h3>{t('Comptes', 'Accounts')}</h3></div>
                <p className="muted small">{t('Claude, ChatGPT, Antigravity, Grok et comptes API. Choisis ton compte par défaut ci-dessous.', 'Claude, ChatGPT, Antigravity, Grok and API accounts. Choose your default account below.')}</p>

                <div className="settings-add-collapsible">
                  <button type="button" className="settings-add-toggle" data-testid="add-account-toggle" aria-expanded={addOpen} onClick={() => setAddOpen(v => !v)}>
                    <span>+ {t('Ajouter un compte', 'Add account')}</span><span aria-hidden="true">{addOpen ? '▴' : '▾'}</span>
                  </button>
                  {addOpen && (
                    <div className="add-account">
                      <div className="provider-tabs" role="group" aria-label={t('Fournisseur du compte', 'Account provider')}>
                        {PROVIDER_TABS.map(p => (
                          <button key={p.id} type="button" aria-pressed={provider === p.id} onClick={() => { setProvider(p.id); setColor(p.color) }}>
                            {p.logo && <img className="provider-tab-icon" src={p.logo} alt="" aria-hidden="true" />}{p.label}
                          </button>
                        ))}
                      </div>
                      {isApiAccount({ provider }) && <AbliterationKeyInput provider={provider === 'experiential' ? 'experiential' : provider === 'grok-api' ? 'grok-api' : 'abliteration'} value={apiKey} onChange={setApiKey} disabled={adding} />}
                      <div className="field-row">
                        <input aria-label={t('Lettre du compte', 'Account letter')} className="field letter" maxLength={1} placeholder={provider === 'codex' ? 'C' : provider === 'grok' || provider === 'grok-api' ? 'X' : 'N'} value={letter} onChange={e => setLetter(e.target.value.toUpperCase())} title={t('Lettre', 'Letter')} />
                        <input aria-label={t('Nom du compte', 'Account name')} className="field" placeholder={provider === 'codex' ? t('Nom (ex. ChatGPT Pro)', 'Name (e.g. ChatGPT Pro)') : provider === 'grok' ? t('Nom (ex. SuperGrok)', 'Name (e.g. SuperGrok)') : t('Nom (ex. Travail, Perso)', 'Name (e.g. Work, Personal)')} value={label} onChange={e => setLabel(e.target.value)} onKeyDown={e => e.key === 'Enter' && void add()} />
                        <button type="button" className="btn primary" disabled={adding || (isApiAccount({ provider }) && !apiKey.trim())} onClick={() => void add()}>
                          {isApiAccount({ provider })
                            ? t(adding ? 'Vérification…' : 'Connecter la clé API', adding ? 'Checking…' : 'Connect API key')
                            : t(adding ? 'Préparation…' : provider === 'antigravity' ? 'Se connecter avec Google' : provider === 'grok' ? 'Se connecter avec Grok' : provider === 'codex' ? 'Se connecter avec ChatGPT' : 'Ajouter et se connecter', adding ? 'Preparing…' : provider === 'antigravity' ? 'Sign in with Google' : provider === 'grok' ? 'Sign in with Grok' : provider === 'codex' ? 'Sign in with ChatGPT' : 'Add and sign in')}
                        </button>
                      </div>
                      <AccountColors value={color} disabled={adding} onChange={setColor} />
                      <div className="muted small">{providerHint}</div>
                      {activeTabDef?.helpUrl && activeTabDef.helpLabel && (
                        <button type="button" className="btn small" onClick={() => void api.openExternal(activeTabDef.helpUrl!)}>{t(...activeTabDef.helpLabel)} ↗</button>
                      )}
                    </div>
                  )}
                </div>

                <AccountList accounts={accounts}>
                  {a => (
                    <AccountCard
                      a={a}
                      isDefault={prefs.defaultAccountId === a.id}
                      now={now}
                      check={setupSnap?.checks.find(c => c.accountId === a.id && c.identity === accountSetupIdentity(a))}
                      localInfo={setupSnap?.accountTools?.[a.id]}
                      onInspect={async () => { if (typeof api.inspectSetupAccount === 'function') await run(api.inspectSetupAccount(a.id)); await refreshTools() }}
                      onSelectCloud={async () => { if (typeof api.selectCloudEnvironment === 'function') await run(api.selectCloudEnvironment(a.id)) }}
                    />
                  )}
                </AccountList>

                <section className="security">
                  <h3>{t('Bascule automatique', 'Automatic failover')}</h3>
                  <ToggleRow small checked={prefs.autoSwitch} onChange={autoSwitch => void run(api.setPrefs({ autoSwitch }))}>
                    {t('Quand un compte Claude atteint sa limite, continuer automatiquement sur un autre compte Claude connecté', 'When a Claude account hits its usage limit, continue automatically on another connected Claude account')}
                  </ToggleRow>
                  <ToggleRow small checked={prefs.fallbackToChatGPT === true} disabled={!prefs.autoSwitch} onChange={fallbackToChatGPT => void run(api.setPrefs({ fallbackToChatGPT }))}>
                    {t('Si tous les comptes Claude connectés sont à leur limite, continuer sur ChatGPT/Codex disponible', 'If every connected Claude account is at its limit, continue on an available ChatGPT/Codex account')}
                  </ToggleRow>
                </section>
              </>
            )}

            {activeTab === 'vault' && <PasswordVaultPanel />}

            {activeTab === 'general' && (
              <>
                <h3>{t('Général', 'General')}</h3>
                <div className="settings-language field-row">
                  <label htmlFor="app-language">{t('Langue de l’app', 'App language')}</label>
                  <span className="spacer" />
                  <select id="app-language" className="field" value={language} onChange={e => void run(api.setPrefs({ language: e.target.value as 'fr' | 'en' }))}>
                    <option value="fr">Français</option>
                    <option value="en">English</option>
                  </select>
                </div>
                <AppearanceSettings />
                <section className="security">
                  <h3>{t('Notifications', 'Notifications')}</h3>
                  <ToggleRow small checked={prefs.notifications !== 'all'} onChange={on => void run(api.setPrefs({ notifications: on ? 'important' : 'all' }))}>
                    {t('Seulement l’important : questions, décisions, erreurs et fin de ce que tu as demandé toi-même', 'Only what matters: questions, decisions, errors and the end of what you asked for yourself')}
                  </ToggleRow>
                  <div className="muted small">{t('Les échanges entre agents et les réveils en arrière-plan gardent leur point non lu dans la barre latérale.', 'Agents messaging each other and background wake-ups keep their unread dot in the sidebar.')}</div>
                </section>
                <section className="security">
                  <h3>{t('Réponses proposées', 'Suggested replies')}</h3>
                  <ToggleRow small checked={prefs.promptSuggestions !== false} onChange={promptSuggestions => void run(api.setPrefs({ promptSuggestions }))}>
                    {t('Proposer ta prochaine réponse dans le champ vide (Claude) : Tab pour la reprendre, Entrée pour l’envoyer', 'Suggest your next reply in the empty message box (Claude): Tab to use it, Enter to send it')}
                  </ToggleRow>
                  <div className="muted small">{t('Utilise un peu de quota, seulement après tes propres messages. Jamais sur un compte facturé à l’usage ni quand le quota est presque épuisé.', 'Uses a little quota, only after your own messages. Never on an account billed by use or when the quota is almost used up.')}</div>
                </section>
                <section className="security">
                  <h3>{t('Pendant le travail', 'While work is running')}</h3>
                  <ToggleRow small checked={prefs.stayAvailable !== false} onChange={stayAvailable => void run(api.setPrefs({ stayAvailable }))}>
                    {t('Garder la conversation disponible : le travail long se fait en arrière-plan, avec le même modèle', 'Keep the conversation available: long work runs in the background, with the same model')}
                  </ToggleRow>
                  <div className="muted small">{t('Pour les comptes Claude et Google Antigravity. Rien ne s’ajoute dans la barre latérale. S’applique au prochain message.', 'For Claude and Google Antigravity accounts. Nothing is added to the sidebar. Applies from the next message.')}</div>
                </section>
                <section className="security settings-permissions-grid">
                  <h3>{t('Permissions par défaut', 'Default permissions')}</h3>
                  <p className="muted small">{t('Mode appliqué par défaut à chaque nouvelle conversation (modifiable à tout moment dans le composeur).', 'Mode applied by default to new conversations (adjustable anytime in the composer).')}</p>
                  {([
                    { label: t('Claude & ChatGPT (Codex)', 'Claude & ChatGPT (Codex)'), aria: t('Permissions par défaut (Claude & ChatGPT)', 'Default permissions (Claude & ChatGPT)'), testId: 'default-mode-select', prov: 'claude' as const, value: prefs.defaultMode, key: 'defaultMode' as const },
                    { label: t('Google Antigravity', 'Google Antigravity'), aria: t('Permissions par défaut (Google Antigravity)', 'Default permissions (Google Antigravity)'), testId: 'antigravity-mode-select', prov: 'antigravity' as const, value: googleMode, key: 'antigravityDefaultMode' as const }
                  ]).map(row => (
                    <label key={row.key} className="field-row">
                      <span>{row.label}</span><span className="spacer" />
                      <select className="field" data-testid={row.testId} aria-label={row.aria} value={row.value} onChange={e => void run(api.setPrefs({ [row.key]: e.target.value as PermissionMode }))}>
                        {permissionModesFor(row.prov).map(o => <option key={o.value} value={o.value}>{t(o.label)}</option>)}
                      </select>
                    </label>
                  ))}
                </section>
                <section className="settings-updates-card" data-testid="public-updates-card">
                  <div className="settings-updates-row">
                    <div>
                      <strong>{t('Mises à jour', 'Updates')}</strong>
                      <div className="muted small">
                        {publicUpdate?.available && publicUpdate.latestVersion
                          ? t(`Version v${publicUpdate.latestVersion} disponible (actuelle : v${publicUpdate.currentVersion})`, `Version v${publicUpdate.latestVersion} available (current: v${publicUpdate.currentVersion})`)
                          : publicUpdate?.error
                            ? publicUpdate.error
                            : publicUpdate?.checkedAt
                              ? t(`À jour (v${publicUpdate.currentVersion})`, `Up to date (v${publicUpdate.currentVersion})`)
                              : t('Vérification silencieuse sur GitHub Releases (aucun téléchargement automatique).', 'Quiet check against GitHub Releases (never downloads automatically).')}
                      </div>
                    </div>
                    <div className="field-row">
                      {publicUpdate?.available && publicUpdate.releaseUrl && (
                        <button type="button" className="btn small primary" onClick={() => void run(api.openExternal(publicUpdate.releaseUrl!))}>{t('Voir la release', 'Open release')} ↗</button>
                      )}
                      <button type="button" className="btn small" disabled={checkingUpdate} onClick={() => void checkUpdatesNow()}>
                        {checkingUpdate ? t('Vérification…', 'Checking…') : t('Vérifier maintenant', 'Check now')}
                      </button>
                    </div>
                  </div>
                </section>
                <section className="security">
                  <h3>{t('Configuration guidée', 'Guided setup')}</h3>
                  <p className="muted small">{t('Relance l’assistant en 2 étapes pour connecter un compte ou changer le dossier de travail.', 'Re-run the 2-step assistant to connect an account or pick a working folder.')}</p>
                  <button type="button" className="btn" onClick={() => openSetup(true)}>{t('Relancer la configuration guidée', 'Re-run guided setup')}</button>
                </section>
              </>
            )}

            {activeTab === 'modules' && (
              <section className="optional-modules" id="optional-modules">
                <h3>{t('Modules optionnels', 'Optional modules')}</h3>
                <p className="muted small">{t('Active ou désactive en un clic les fonctionnalités avancées. Aucun redémarrage requis ; tes données locales sont toujours conservées.', 'Turn advanced features on or off in one click. No restart required; your local data is always kept.')}</p>
                <ModulesPanel context="settings" />
              </section>
            )}

            {activeTab === 'safety' && (
              <>
                <div className="security">
                  <h3>{t('Sécurité des connecteurs', 'Connector safety')}</h3>
                  <ToggleRow small checked={prefs.guardConnectors} onChange={guardConnectors => void run(api.setPrefs({ guardConnectors }))}>
                    {t('Claude : même en « Sans permission », demander avant les actions des connecteurs qui envoient, partagent ou suppriment', 'Claude: even in No approvals mode, ask before connector actions that send, share or delete')}
                  </ToggleRow>
                  <ul className="guard-list muted small">{GUARDED_GROUPS.map(g => <li key={g.label}>{language === 'en' ? g.labelEn : g.label}</li>)}</ul>
                  <div className="muted small">{t('Lire, chercher, préparer un brouillon et créer une page Notion restent libres. Codex applique ses propres permissions selon le mode choisi.', 'Reading, searching, drafting and creating Notion pages stay free. Codex applies its own permissions for the chosen mode.')}</div>
                </div>
                <section className="security">
                  <h3>{t('Règles communes', 'Shared instructions')}</h3>
                  <p className="muted small">{t('Claude et Codex chargent ces règles, ainsi que tes consignes générales. Les nouveaux réglages sont lus au démarrage d’une session moteur.', 'Claude and Codex load these rules along with your global instructions. Changes are read when an engine session starts.')}</p>
                  <div className="field-row">
                    <code className="small">{rulesPath}</code><span className="spacer" />
                    <button type="button" className="btn small" onClick={() => void api.reveal(rulesPath)}>{t('Afficher dans le Finder', 'Show in Finder')}</button>
                  </div>
                </section>
                <PrivacySettings />
              </>
            )}

            {activeTab === 'about' && (
              <section className="security" data-testid="about-settings">
                <h3>{t('À propos', 'About')} {CORE_CONFIG.appName}</h3>
                <dl className="settings-about-grid">
                  <div className="settings-about-row"><dt>{t('Application', 'Application')}</dt><dd><strong>{CORE_CONFIG.appName}</strong>{publicUpdate?.currentVersion ? ` v${publicUpdate.currentVersion}` : ''}</dd></div>
                  <div className="settings-about-row"><dt>{t('Moteur Claude', 'Claude engine')}</dt><dd><span className="mono">{version ?? t('indisponible', 'unavailable')}</span></dd></div>
                  <div className="settings-about-row">
                    <dt>{t('Dossier de données', 'Data directory')}</dt>
                    <dd>
                      <code className="mono small">{dataDir}</code>
                      {dataDir && typeof api.reveal === 'function' && <button type="button" className="btn small" onClick={() => void api.reveal(dataDir)}>{t('Afficher dans le Finder', 'Show in Finder')}</button>}
                    </dd>
                  </div>
                  <div className="settings-about-row">
                    <dt>{t('Licence', 'License')}</dt>
                    <dd>
                      <span>FSL-1.1-ALv2 ({t('code source public et auditable', 'public auditable source')})</span>
                      <button type="button" className="btn small" onClick={() => void api.openExternal?.(CORE_CONFIG.docsUrls.license)}>{t('Détails', 'Details')} ↗</button>
                    </dd>
                  </div>
                </dl>
              </section>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
