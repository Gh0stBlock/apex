import { useState } from 'react'
import {
  generateVaultPassword,
  vaultTargetOrigin,
  type VaultEntrySummary,
  type VaultFillField
} from '../../../shared/passwordVault'
import { useI18n } from '../i18n'
import { api, openSettings, toast } from '../store'
import { IconKey, IconPlus, IconX } from './icons'
import { errorText } from './ui'

interface Props {
  sessionId: string
  tabUrl: string
  matches: VaultEntrySummary[]
  onClose: () => void
  onChanged: () => void
}

export function BrowserVaultBar({ sessionId, tabUrl, matches, onClose, onChanged }: Props) {
  const { t } = useI18n()
  const originInfo = vaultTargetOrigin(tabUrl)
  const [adding, setAdding] = useState(() => matches.length === 0 && !!originInfo)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [totpSecret, setTotpSecret] = useState('')
  const [busy, setBusy] = useState(false)

  const fill = async (entryId: string, submit: boolean, fields?: VaultFillField[]) => {
    if (busy) return
    setBusy(true)
    try {
      const res = await api.vaultFillTab(sessionId, entryId, fields, submit)
      if (!res.filled.length) {
        toast(res.note || t('Aucun champ de connexion détecté sur cette page.', 'No login inputs detected on this page.'))
      } else {
        toast(
          res.submitted
            ? t(`Connecté avec « ${res.label} ».`, `Signed in with "${res.label}".`)
            : t(`Identifiants « ${res.label} » remplis.`, `Filled "${res.label}".`),
          'info'
        )
        onClose()
      }
    } catch (error) {
      toast(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  const saveQuick = async (andFill: boolean) => {
    if (busy || !originInfo) return
    setBusy(true)
    try {
      const created = await api.vaultAdd({
        domains: originInfo.hostWithPort,
        label: originInfo.hostname,
        username,
        password,
        ...(totpSecret.trim() ? { totpSecret: totpSecret.trim() } : {}),
        loginUrl: tabUrl
      })
      setUsername('')
      setPassword('')
      setTotpSecret('')
      setAdding(false)
      onChanged()
      if (andFill) {
        const res = await api.vaultFillTab(sessionId, created.id, undefined, true)
        toast(
          res.filled.length
            ? t(`Enregistré et rempli pour ${created.label}.`, `Saved and filled for ${created.label}.`)
            : t(`Enregistré dans le coffre (${created.label}).`, `Saved to vault (${created.label}).`),
          'info'
        )
        onClose()
      } else {
        toast(t(`Enregistré dans le coffre (${created.label}).`, `Saved to vault (${created.label}).`), 'info')
      }
    } catch (error) {
      toast(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="browser-vault-bar" data-testid="browser-vault-bar">
      <div className="browser-vault-head">
        <strong>
          <IconKey width={12} height={12} aria-hidden="true" />{' '}
          {originInfo
            ? t(`Coffre · ${originInfo.hostWithPort}`, `Vault · ${originInfo.hostWithPort}`)
            : t('Coffre de mots de passe', 'Password vault')}
        </strong>
        <div className="browser-vault-item-actions">
          {originInfo && !adding && (
            <button type="button" className="btn small" onClick={() => setAdding(true)} data-testid="browser-vault-add-toggle">
              <IconPlus width={11} height={11} /> {t('Enregistrer ce site', 'Save this site')}
            </button>
          )}
          <button type="button" className="btn small" onClick={() => { onClose(); openSettings('vault') }}>
            {t('Gérer le coffre', 'Manage vault')}
          </button>
          <button type="button" className="icon-button" aria-label={t('Fermer', 'Close')} onClick={onClose}>
            <IconX width={12} height={12} />
          </button>
        </div>
      </div>

      {!originInfo && (
        <span className="muted small">
          {t(
            'Ouvre une page HTTPS (ou localhost) pour remplir ou enregistrer un mot de passe.',
            'Open an HTTPS (or localhost) page to fill or save a login.'
          )}
        </span>
      )}

      {originInfo && matches.length > 0 && (
        <div className="browser-vault-items">
          {matches.map(entry => (
            <div key={entry.id} className="browser-vault-item" data-vault-match={entry.id}>
              <div className="browser-vault-item-info">
                <strong>{entry.label}</strong>
                <span>{entry.username || entry.domains[0]}</span>
              </div>
              <div className="browser-vault-item-actions">
                <button type="button" className="btn small primary" disabled={busy} onClick={() => void fill(entry.id, true)}>
                  {t('Connexion', 'Sign in')}
                </button>
                <button type="button" className="btn small" disabled={busy} onClick={() => void fill(entry.id, false)}>
                  {t('Remplir', 'Fill')}
                </button>
                {entry.hasTotp && (
                  <button type="button" className="btn small" disabled={busy} onClick={() => void fill(entry.id, true, ['totp'])}>
                    2FA
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {originInfo && adding && (
        <div className="browser-vault-quick" data-testid="browser-vault-quick-form">
          <input
            aria-label={t('Identifiant / Email', 'Username / Email')}
            placeholder={t('Identifiant / Email', 'Username / Email')}
            value={username}
            onChange={e => setUsername(e.target.value)}
          />
          <div className="vault-secret-input">
            <input
              type="password"
              aria-label={t('Mot de passe', 'Password')}
              placeholder={t('Mot de passe', 'Password')}
              autoComplete="new-password"
              value={password}
              onChange={e => setPassword(e.target.value)}
            />
            <button type="button" className="btn small" onClick={() => setPassword(generateVaultPassword(20))}>
              {t('Générer', 'Gen')}
            </button>
          </div>
          <div className="browser-vault-quick-full">
            <input
              aria-label={t('Secret 2FA / TOTP (facultatif)', '2FA / TOTP secret (optional)')}
              placeholder={t('Secret 2FA / TOTP (facultatif)', '2FA / TOTP secret (optional)')}
              value={totpSecret}
              onChange={e => setTotpSecret(e.target.value)}
            />
          </div>
          <div className="browser-vault-quick-actions">
            {matches.length > 0 && (
              <button type="button" className="btn small" onClick={() => setAdding(false)}>
                {t('Annuler', 'Cancel')}
              </button>
            )}
            <button type="button" className="btn small" disabled={busy || (!username.trim() && !password)} onClick={() => void saveQuick(false)}>
              {t('Enregistrer', 'Save')}
            </button>
            <button type="button" className="btn small primary" disabled={busy || (!username.trim() && !password)} onClick={() => void saveQuick(true)}>
              {t('Enregistrer & remplir', 'Save & fill')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
