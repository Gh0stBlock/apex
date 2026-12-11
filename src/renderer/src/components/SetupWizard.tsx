import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { accountMode, permissionModesFor, providerMode } from '../../../shared/accountModels'
import type { EngineKind } from '../../../shared/managedRuntimes'
import { accountSetupIdentity, matchesExpectedEmail, setupAccountReady, type SetupSnapshot } from '../../../shared/onboarding'
import type { TelemetryPreview } from '../../../shared/telemetry'
import { isApiAccount, providerOf, PROVIDER_LABELS, PROVIDER_NAMES, type Account, type PermissionMode } from '../../../shared/types'
import { useI18n } from '../i18n'
import { api, openAccounts, openSettings, openSetup, setNewDraft, toast, useApp } from '../store'
import { Badge } from './Badge'
import { IconX } from './icons'
import { SetupAccountForm } from './SetupAccountForm'
import { AccountLoginHelp, SetupDownloads, SetupServices, SetupWorkspaceExtras } from './SetupExtras'
import { errorText } from './ui'
import './privacy-settings.css'
import './setup.css'

function SetupAccount({ account, busy, onVerify }: { account: Account; busy: boolean; onVerify: () => void }) {
  const { t } = useI18n()
  const match = matchesExpectedEmail(account)
  const apiAccount = isApiAccount(account)
  const verified = account.loggedIn && match
  const status = account.loginPending
    ? t('Connexion en cours…', 'Signing in…')
    : !account.loggedIn ? t('Non connecté', 'Not connected')
      : apiAccount ? t('Clé API vérifiée', 'Verified API key')
        : account.email ?? t('Email non fourni', 'Email not supplied')

  return (
    <li className="setup-account">
      <Badge account={account} size={28} />
      <div>
        <strong>{account.label}</strong>
        <span>{status}</span>
        <small className="muted">{PROVIDER_NAMES[providerOf(account)]}{account.orgName ? ` · ${account.orgName}` : ''}</small>
        {account.expectedEmail && !match && <small className="limit-text">{t('Email attendu', 'Expected email')} : {account.expectedEmail}</small>}
        {account.error && <small role="alert" className="limit-text">{t(account.error)}</small>}
        {account.loggedIn && !match && (
          <button type="button" className="setup-use-email" disabled={busy}
            onClick={() => void api.updateAccount(account.id, { expectedEmail: '' }).catch(e => toast(errorText(e)))}>
            {t('Garder cet email vérifié', 'Keep this verified email')}
          </button>
        )}
      </div>
      <button type="button" className="btn small" disabled={busy || account.loginPending}
        onClick={() => verified ? onVerify() : apiAccount ? (openSetup(false), openAccounts(true)) : void api.loginAccount(account.id).catch(e => toast(errorText(e)))}>
        {t(verified ? 'Vérifier' : 'Se connecter', verified ? 'Verify' : 'Sign in')}
      </button>
    </li>
  )
}

function trapSetupFocus(event: KeyboardEvent<HTMLDialogElement>): void {
  if (event.key !== 'Tab') return
  const fields = [...event.currentTarget.querySelectorAll<HTMLElement>('button,input,select,textarea,a[href],summary,[tabindex]')]
    .filter(f => f.tabIndex >= 0 && !f.matches(':disabled') && f.getClientRects().length > 0)
  const first = fields[0], last = fields.at(-1), active = document.activeElement
  if (!first) { event.preventDefault(); return }
  if (event.shiftKey && (active === first || !event.currentTarget.contains(active))) { event.preventDefault(); last?.focus() }
  else if (!event.shiftKey && (active === last || !event.currentTarget.contains(active))) { event.preventDefault(); first.focus() }
}

export function SetupWizard() {
  const { t } = useI18n()
  const accounts = useApp(s => s.accounts)
  const prefs = useApp(s => s.prefs)
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const action = useRef(false)
  const [step, setStep] = useState(0)
  const [snapshot, setSnapshot] = useState<SetupSnapshot | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [accountId, setAccountId] = useState(prefs.defaultAccountId ?? accounts[0]?.id ?? '')
  const [cwd, setCwd] = useState(prefs.lastCwd ?? '')
  const [mode, setMode] = useState<PermissionMode>(prefs.setupCompleted ? prefs.defaultMode : 'default')
  const [googleMode, setGoogleMode] = useState<PermissionMode>(providerMode('antigravity', prefs.antigravityDefaultMode ?? prefs.defaultMode))
  const [statsChoice, setStatsChoice] = useState<'share' | 'decline' | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [preview, setPreview] = useState<TelemetryPreview | null>(null)

  const refresh = async (force = false) => {
    const next = await api.setupState(force)
    setSnapshot(next)
    setCwd(current => current || next.defaultCwd)
  }

  const readyAccounts = accounts.filter(setupAccountReady)
  const selected = readyAccounts.find(a => a.id === accountId) ?? readyAccounts[0]
  const current = selected ?? accounts.find(a => a.id === accountId) ?? accounts[0]
  const check = snapshot?.checks.find(c => c.accountId === current?.id && current && c.identity === accountSetupIdentity(current))
  const hasAccount = !!selected
  const pendingLogin = accounts.some(a => a.loginPending)
  const needsPolling = pendingLogin
    || snapshot?.installations?.some(r => r.phase === 'downloading' || r.phase === 'verifying') === true
    || snapshot?.selections?.some(r => r.state === 'selecting') === true

  // Initial load once on mount.
  useEffect(() => {
    dialog.current?.showModal()
    void refresh().catch(err => setError(errorText(err)))
  }, [])

  // Conditional polling: ONLY while a sign-in, engine download, or cloud selection is actively running.
  useEffect(() => {
    if (!needsPolling) return
    const timer = window.setInterval(() => { if (!document.hidden) void refresh().catch(() => undefined) }, 2000)
    return () => window.clearInterval(timer)
  }, [needsPolling])

  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
    if (dialog.current) dialog.current.scrollTop = 0
  }, [step])

  const act = async (fn: () => Promise<unknown>) => {
    if (action.current) return
    action.current = true
    setBusy(true)
    setError('')
    try {
      await fn()
      await refresh()
    } catch (err) {
      const msg = errorText(err)
      setError(/^(Préparation|Connexion) annulée/.test(msg) ? '' : msg)
      await refresh().catch(() => undefined)
    } finally {
      action.current = false
      setBusy(false)
    }
  }

  const retryEngine = (engine: EngineKind) => { void act(async () => { await api.installEngine(engine); await refresh(true) }) }

  const chooseStats = async (choice: 'share' | 'decline') => {
    setStatsChoice(choice)
    if (typeof api.telemetrySetPrefs !== 'function') return
    try { await api.telemetrySetPrefs({ usageSummaryOptIn: choice === 'share', onboardingPrompted: true }) }
    catch (err) { toast(errorText(err)) }
  }

  const togglePreview = async (open: boolean) => {
    setPreviewOpen(open)
    if (!open || typeof api.telemetryPreview !== 'function') return
    try { setPreview(await api.telemetryPreview()) } catch (err) { toast(errorText(err)) }
  }

  const labels = [t('Connecter un compte', 'Connect account'), t('Espace & Démarrer', 'Workspace & Start')]
  const google = providerOf(selected) === 'antigravity'
  const effectiveMode = accountMode(selected, google ? googleMode : mode)

  const finish = async () => {
    if (!selected) return
    await api.completeSetup(cwd, effectiveMode, selected.id)
    setNewDraft({ accountId: selected.id, cwd, permissionMode: effectiveMode })
    openSetup(false)
    window.requestAnimationFrame?.(() => {
      if (!document.querySelector('dialog[open], .modal-backdrop')) {
        document.querySelector<HTMLTextAreaElement>('.new-composer textarea')?.focus()
      }
    })
  }

  const loadingModels = accounts.some(a => a.loggedIn && !a.loginPending && matchesExpectedEmail(a) && providerOf(a) !== 'claude' && !a.models?.length && !a.error)

  return (
    <dialog ref={dialog} className="modal setup-modal" aria-labelledby="setup-title" onKeyDown={trapSetupFocus}
      onCancel={e => { if (busy) e.preventDefault(); else openSetup(false) }}>
      <div className="modal-head">
        <div>
          <p className="small muted">Apex · {t('Configuration guidée', 'Guided setup')}</p>
          <h2 ref={heading} tabIndex={-1} id="setup-title">
            {step === 0 ? t('Connecte ton compte', 'Connect your account') : t('Espace de travail & Démarrer', 'Workspace & Start')}
          </h2>
        </div>
        <select className="field setup-language" aria-label="Langue / Language" value={prefs.language ?? 'fr'}
          onChange={e => void api.setPrefs({ language: e.target.value as 'fr' | 'en' }).catch(err => setError(errorText(err)))}>
          <option value="fr">Français</option>
          <option value="en">English</option>
        </select>
        <button type="button" className="icon-button" aria-label={t('Fermer', 'Close')} disabled={busy} onClick={() => openSetup(false)}><IconX /></button>
      </div>

      <nav className="setup-steps" aria-label={t('Étapes de configuration', 'Setup steps')}>
        {labels.map((label, index) => (
          <button type="button" key={label} aria-current={step === index ? 'step' : undefined} disabled={busy} onClick={() => setStep(index)}>
            <span>{index + 1}</span>{label}
          </button>
        ))}
      </nav>

      {error && <p className="notice error" role="alert">{t(error)}</p>}
      <SetupDownloads snapshot={snapshot} busy={busy} onRetry={retryEngine} />

      {step === 0 ? (
        <>
          <p className="setup-intro muted">
            {t('Apex réunit tes comptes Claude, ChatGPT et Google dans un seul espace local sur ton Mac. Connecte un premier compte ci-dessous, puis enchaîne avec tes autres abonnements si tu le souhaites.', 'Apex brings your Claude, ChatGPT and Google accounts into one local workspace on your Mac. Connect your first account below, then add any other subscriptions right here.')}
          </p>
          {readyAccounts.length > 0 && (
            <div className="setup-ready-banner" role="status">
              <strong>{readyAccounts.length} {readyAccounts.length > 1 ? t('comptes prêts', 'accounts ready') : t('compte prêt', 'account ready')}</strong>
              <span>{t('Ajoute un autre compte ci-dessous ou clique sur Continuer.', 'Add another account below or click Continue.')}</span>
            </div>
          )}
          <ul className="setup-accounts">
            {accounts.map(account => <SetupAccount key={account.id} account={account} busy={busy} onVerify={() => void act(() => api.checkAccount(account.id))} />)}
          </ul>
          {pendingLogin && (
            <p className="setup-login-status" role="status">
              {t('Termine la connexion dans ton navigateur, puis reviens ici. Ton adresse vérifiée s’affichera automatiquement.', 'Finish signing in in your browser, then return here. Your verified email will appear automatically.')}
            </p>
          )}
          {loadingModels && (
            <p className="small muted" role="status">
              {t('Connexion vérifiée. Chargement des modèles disponibles… Si cela dure, clique sur Vérifier.', 'Sign-in verified. Loading available models… If this takes a while, click Verify.')}
            </p>
          )}
          {accounts.filter(a => a.loginPending).map(a => <AccountLoginHelp key={a.id} account={a} />)}
          <div className="setup-add-card">
            <SetupAccountForm
              accounts={accounts}
              busy={busy || pendingLogin}
              act={act}
              onConnected={setAccountId}
              reuse={provider => accounts.find(a => !isApiAccount(a) && providerOf(a) === provider && !a.loggedIn && !a.loginPending)?.id}
            />
          </div>
          {snapshot && (
            <details className="setup-optional">
              <summary>{t('Diagnostic des composants', 'Component diagnostics')}</summary>
              <div className="setup-engines">
                {(['claude', 'codex'] as const).map(engine => {
                  const available = engine === 'claude' ? snapshot.claudeAvailable : snapshot.codexAvailable
                  return (
                    <div key={engine}>
                      <strong>{engine === 'claude' ? 'Claude' : 'ChatGPT'}</strong>
                      <span>{available ? t('Prêt', 'Ready') : t('Préparation automatique à la connexion', 'Prepared automatically at sign-in')}</span>
                      {!available && <button type="button" className="btn small" disabled={busy} onClick={() => retryEngine(engine)}>{t('Préparer', 'Prepare')}</button>}
                    </div>
                  )
                })}
              </div>
            </details>
          )}
        </>
      ) : (
        <>
          <h3>{t('Ton dossier de travail', 'Your working folder')}</h3>
          <p className="muted">
            {t('Apex propose un dossier pour tes nouveaux fichiers. Il sera créé au démarrage si nécessaire. Tu peux aussi choisir un dossier existant.', 'Apex suggests a folder for your new files. It will be created when you start if needed. You can also choose an existing folder.')}
          </p>
          <div className="setup-folder">
            <code>{cwd || t('À choisir', 'Choose a folder')}</code>
            <button type="button" className="btn" disabled={busy}
              onClick={() => void api.pickFolder().then(path => { if (path) setCwd(path) }).catch(err => setError(errorText(err)))}>
              {t('Choisir', 'Choose')}
            </button>
          </div>
          <label className="setup-label setup-default-account">
            {t('Compte utilisé pour commencer', 'Account to start with')}
            <select className="field" value={selected?.id ?? ''} disabled={busy} onChange={e => setAccountId(e.target.value)}>
              {!selected && <option value="">{t('Connecte un compte', 'Connect an account')}</option>}
              {readyAccounts.map(a => <option key={a.id} value={a.id}>{a.label} · {a.email ?? PROVIDER_LABELS[providerOf(a)]}</option>)}
            </select>
          </label>

          <details className="setup-optional setup-cloud-box" data-testid="setup-optional-advanced">
            <summary>{t('Facultatif : Permissions & Cloud', 'Optional: Permissions & Cloud')}</summary>
            <label className="setup-label" style={{ marginTop: 10 }}>
              {t('Permissions par défaut', 'Default permissions')}
              <select className="field" value={effectiveMode} disabled={busy} onChange={e => (google ? setGoogleMode : setMode)(e.target.value as PermissionMode)}>
                {permissionModesFor(providerOf(selected)).map(o => <option key={o.value} value={o.value}>{t(o.label)}</option>)}
              </select>
            </label>
            <SetupServices
              account={current}
              check={check}
              localInfo={current ? snapshot?.accountTools?.[current.id] : undefined}
              busy={busy}
              onAccount={setAccountId}
              onCheck={() => { if (current) void act(() => api.inspectSetupAccount(current.id)) }}
              onSelectCloud={typeof api.selectCloudEnvironment === 'function' ? () => { if (current) void act(() => api.selectCloudEnvironment(current.id)) } : undefined}
            />
            <SetupWorkspaceExtras />
          </details>

          <section className="privacy-card-onboarding" data-testid="onboarding-privacy-card">
            <h3>{t('Aidez à faire évoluer Apex', 'Help shape Apex')}</h3>
            <p className="muted">
              {t('Apex tourne sur votre Mac avec vos propres comptes. Vos prompts, votre code, vos fichiers et vos comptes n’en sortent jamais, sauf vers le fournisseur d’IA que vous avez choisi.', 'Apex runs on your Mac with your own accounts. Your prompts, code, files and accounts never leave it, except to the AI provider you chose.')}
            </p>
            <p className="muted">
              {t('Pour savoir quelles fonctions comptent vraiment, vous pouvez partager une fois par jour un petit résumé anonyme : version d’Apex, fournisseurs et modules activés, ordres de grandeur d’utilisation. Aucun identifiant, aucune adresse IP conservée, rien de vos conversations.', 'To learn which features matter, you can share a small anonymous summary once a day: Apex version, which providers and modules are on, and rough usage counts. No identifier, no IP address stored, nothing from your conversations.')}
            </p>
            <details className="privacy-details" open={previewOpen || undefined} onToggle={e => void togglePreview((e.currentTarget as HTMLDetailsElement).open)}>
              <summary>{t('Voir exactement ce qui serait envoyé', 'See exact JSON')}</summary>
              {preview
                ? <pre className="privacy-json" data-testid="onboarding-json-preview">{JSON.stringify(preview.tier1Payload, null, 2)}</pre>
                : <p className="small muted" style={{ marginTop: 6 }}>{t('Aperçu anonyme sans identifiant.', 'Anonymous preview with zero identifiers.')}</p>}
            </details>
            <div className="privacy-choice-row" role="group" aria-label={t('Statistiques anonymes', 'Anonymous stats')}>
              {([
                ['share', t('Partager les stats anonymes', 'Share anonymous stats')],
                ['decline', t('Non merci', 'No thanks')]
              ] as const).map(([choice, label]) => (
                <button key={choice} type="button" className="privacy-choice-btn" aria-pressed={statsChoice === choice} disabled={busy} onClick={() => void chooseStats(choice)}>
                  {label}
                </button>
              ))}
            </div>
            <p className="small muted">
              {t('Modifiable à tout moment dans Réglages > Sécurité & Vie privée. Par ailleurs, Apex vérifie les mises à jour une fois par jour (version et type de Mac, comptage anonyme). Désactivable à tout moment.', 'You can change this anytime in Settings > Safety & Privacy. Separately, Apex checks for updates once a day (version and Mac type, counted anonymously). Either can be turned off anytime.')}
            </p>
          </section>

          <p className="setup-relaunch-note small muted" data-testid="onboarding-launch-relaunch">
            {t('Astuce : dans n’importe quelle conversation, dis « relance ces agents à chaque fois que j’ouvre Apex ». Apex les relancera alors à chaque ouverture, une fois chacun, et signalera dans le fil ceux qu’il a dû passer. Tu peux aussi l’activer ou l’arrêter depuis le menu ⋯ d’une conversation.', 'Tip: in any conversation, say “relaunch these agents every time I open Apex”. Apex then restarts them on each launch, once each, and flags in the thread any it had to skip. You can also turn this on or off from a conversation’s ⋯ menu.')}
          </p>
          <p className="setup-modules-note small muted">
            {t('Les modules optionnels (Agent Chat, Accès iPhone, Delivery, etc.) sont désactivés par défaut et activables en un clic dans ', 'Optional modules (Agent Chat, iPhone Companion, Delivery, etc.) start off and can be turned on in one click in ')}
            <button type="button" className="linklike" onClick={() => { openSetup(false); openSettings?.('modules') }}>
              {t('Réglages > Modules', 'Settings > Modules')}
            </button>.
          </p>
        </>
      )}

      <footer className="setup-footer">
        <button type="button" className="btn" disabled={busy} onClick={() => (step ? setStep(step - 1) : openSetup(false))}>
          {t(step ? 'Retour' : 'Plus tard', step ? 'Back' : 'Later')}
        </button>
        <span className="spacer" />
        {step === 0
          ? <button type="button" className="btn primary" disabled={busy || !hasAccount} onClick={() => setStep(1)}>{t('Continuer', 'Continue')}</button>
          : <button type="button" className="btn primary" disabled={busy || !hasAccount || !cwd} onClick={() => void act(finish)}>{t('Commencer', 'Start')}</button>}
      </footer>
    </dialog>
  )
}
