import { useEffect, useState } from 'react'
import type { EngineKind } from '../../../shared/managedRuntimes'
import type { AccountLocalTools, AccountSetupCheck, SetupSnapshot } from '../../../shared/onboarding'
import { isApiAccount, providerOf, PROVIDER_LABELS, type Account } from '../../../shared/types'
import { useI18n } from '../i18n'
import { api, toast, useApp } from '../store'
import { AccountToolsView } from './AccountToolsView'
import { Badge } from './Badge'
import { errorText, ToggleRow } from './ui'
import './setup.css'

export function SetupDownloads({ snapshot, busy = false, onRetry }: {
  snapshot: SetupSnapshot | null
  busy?: boolean
  onRetry?: (engine: EngineKind) => void
}) {
  const { t } = useI18n()
  return (
    <>
      {snapshot?.installations?.filter(row => row.phase !== 'ready').map(row => {
        const active = row.phase === 'downloading' || row.phase === 'verifying'
        const retryable = row.phase === 'error' || row.phase === 'cancelled'
        const message = row.phase === 'cancelled'
          ? t('Préparation annulée. Tu peux réessayer.', 'Preparation canceled. You can try again.')
          : row.phase === 'error'
            ? t(row.error ?? 'Téléchargement du moteur officiel indisponible. Réessaie.')
            : row.phase === 'verifying'
              ? t('Vérification du composant…', 'Verifying the component…')
              : `${t('Téléchargement', 'Downloading')} · ${Math.floor(row.downloaded / 1e6)} / ${Math.ceil(row.total / 1e6)} ${t('Mo', 'MB')}`
        return (
          <div className="setup-download" key={row.engine} role="status" data-phase={row.phase}>
            <strong>{PROVIDER_LABELS[row.engine]}</strong>
            <span>{message}</span>
            {active && (
              <button type="button" className="btn small" onClick={() => void api.cancelEngine(row.engine).catch(e => toast(errorText(e)))}>
                {t('Annuler', 'Cancel')}
              </button>
            )}
            {retryable && (
              <button type="button" className="btn small primary" disabled={busy}
                onClick={() => onRetry ? onRetry(row.engine) : void api.installEngine(row.engine).catch(e => toast(errorText(e)))}>
                {t('Réessayer', 'Retry')}
              </button>
            )}
            {row.phase === 'downloading' && <progress value={row.downloaded} max={row.total} aria-label={t('Téléchargement du composant', 'Component download')} />}
          </div>
        )
      })}
    </>
  )
}

export function AccountLoginHelp({ account }: { account: Account }) {
  const { t } = useI18n()
  const [code, setCode] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { setCode(''); setError('') }, [account.id, account.loginPending])
  if (!account.loginPending) return null
  return (
    <div className="setup-login-help" role="group" aria-label={`${t('Connexion', 'Sign-in')} · ${account.label}`}>
      {providerOf(account) === 'grok' && (account.loginCode || account.loginUrl) && (
        <div className="setup-login-device" role="status">
          {account.loginCode && (
            <span className="setup-login-code-row">
              <span>{t('Code à confirmer dans le navigateur :', 'Code to confirm in your browser:')}</span>
              <code className="setup-login-code">{account.loginCode}</code>
            </span>
          )}
          {account.loginUrl && (
            <button type="button" className="btn small" onClick={() => void api.openExternal(account.loginUrl!).catch(e => toast(errorText(e)))}>
              {t('Ouvrir la page de connexion', 'Open sign-in page')} ↗
            </button>
          )}
        </div>
      )}
      <button type="button" className="btn small" onClick={() => void api.cancelAccountLogin(account.id).catch(e => toast(errorText(e)))}>
        {t('Annuler la connexion', 'Cancel sign-in')} · {account.label}
      </button>
      {providerOf(account) === 'claude' && (
        <details>
          <summary>{t('Claude affiche un code de connexion ?', 'Claude is showing a sign-in code?')}</summary>
          <form onSubmit={e => {
            e.preventDefault()
            if (pending) return
            setPending(true); setError('')
            void api.submitAccountLoginCode(account.id, code).then(() => setCode('')).catch(err => setError(errorText(err))).finally(() => setPending(false))
          }}>
            <label>
              {t('Code fourni par Claude', 'Code provided by Claude')}
              <input className="field" type="password" autoComplete="off" spellCheck={false} maxLength={4096} value={code} onChange={e => setCode(e.target.value)} disabled={pending} />
            </label>
            <button type="submit" className="btn small" disabled={pending || !code.trim()}>{t('Valider le code', 'Submit code')}</button>
          </form>
          {error && <p className="notice error" role="alert">{error}</p>}
        </details>
      )}
    </div>
  )
}

export function SetupServices({ account, check, localInfo, busy, onAccount, onCheck, onSelectCloud }: {
  account: Account | undefined
  check?: AccountSetupCheck
  localInfo?: AccountLocalTools
  busy: boolean
  onAccount: (id: string) => void
  onCheck: () => void
  onSelectCloud?: () => void
}) {
  const { t } = useI18n()
  const accounts = useApp(s => s.accounts)
  if (!account) return <p className="muted">{t('Connecte d’abord un compte.', 'Connect an account first.')}</p>
  const statusText = account.email ?? (account.loggedIn ? (isApiAccount(account) ? t('Clé API vérifiée', 'Verified API key') : t('Connecté', 'Connected')) : t('À connecter', 'Sign in needed'))
  return (
    <section className="setup-services">
      {accounts.length > 1 && (
        <div className="setup-account-pills" role="group" aria-label={t('Compte à configurer', 'Account to configure')}>
          {accounts.map(row => (
            <button type="button" key={row.id} className="setup-account-pill" aria-pressed={row.id === account.id} onClick={() => onAccount(row.id)}>
              <Badge account={row} size={16} dim={!row.loggedIn} /><span>{row.label}</span>
            </button>
          ))}
        </div>
      )}
      <p>{t('Compte', 'Account')} : <strong>{statusText}</strong></p>
      <AccountToolsView mode="inline" account={account} check={check} localInfo={localInfo} busy={busy} onInspect={onCheck} onSelectCloud={onSelectCloud} />
      {account.cloudEnvId && (
        <details><summary>{t('Environnement enregistré', 'Saved environment')}</summary><code>{account.cloudEnvId}</code></details>
      )}
    </section>
  )
}

export function SetupWorkspaceExtras() {
  const { t } = useI18n()
  const prefs = useApp(s => s.prefs)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <details className="setup-optional">
      <summary>{t('Organiser mes conversations (facultatif)', 'Organize my conversations (optional)')}</summary>
      <section className="setup-personal-folders">
        <h3>{t('Tes dossiers de conversations', 'Your conversation folders')}</h3>
        <p className="small muted">{t('Choisis les noms qui te correspondent. Tu pourras les modifier ou en ajouter dans la barre latérale.', 'Choose names that suit you. Rename or add folders later in the sidebar.')}</p>
        <ul>{(prefs.customFolders ?? []).map(f => <li key={f.id}>{f.name}</li>)}</ul>
        <form className="field-row" onSubmit={e => {
          e.preventDefault()
          if (busy || !name.trim()) return
          setBusy(true)
          void api.createFolder(name).then(() => setName('')).catch(err => toast(errorText(err))).finally(() => setBusy(false))
        }}>
          <label className="setup-folder-name">
            {t('Nom du dossier', 'Folder name')}
            <input className="field" value={name} maxLength={64} onChange={e => setName(e.target.value)} placeholder={t('Travail, Personnel, Création…', 'Work, Personal, Creative…')} disabled={busy} />
          </label>
          <button type="submit" className="btn small" disabled={busy || !name.trim()}>{t('Créer', 'Create')}</button>
        </form>
        <ToggleRow small checked={prefs.hideEmptySystemFolders === true}
          onChange={checked => void api.setPrefs({ hideEmptySystemFolders: checked }).catch(err => toast(errorText(err)))}>
          {t('Masquer les catégories automatiques vides', 'Hide empty automatic categories')}
        </ToggleRow>
      </section>
    </details>
  )
}
