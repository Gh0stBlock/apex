import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { VaultRequest } from '../../../shared/passwordVault'
import { useI18n } from '../i18n'
import { api, toast, useApp } from '../store'
import { IconEye, IconEyeOff, IconKey } from './icons'
import { ipcErrorText, ToggleRow } from './ui'
import './password-vault.css'
import './workbench.css'

/** The pop-up opens by itself: wait for a pause so it never catches what is being typed elsewhere. */
export const TYPING_PAUSE_MS = 1200

/** Login an agent asked for. The main window shows every request, a detached window only its conversation's. */
export function VaultRequestDialog({ conversationId }: { conversationId?: string | null }) {
  const request = useApp(s => conversationId ? s.vaultRequests.find(r => r.conversationId === conversationId) : s.vaultRequests[0])
  const id = request?.id, lastKey = useRef(0)
  const [openId, setOpenId] = useState<string>()
  useEffect(() => {
    const typed = () => { lastKey.current = Date.now() }
    window.addEventListener('keydown', typed, true)
    return () => window.removeEventListener('keydown', typed, true)
  }, [])
  useEffect(() => {
    if (!id) return
    let timer = 0
    const open = () => {
      const left = lastKey.current + TYPING_PAUSE_MS - Date.now()
      if (left > 0) timer = window.setTimeout(open, left)
      else setOpenId(id)
    }
    open()
    return () => window.clearTimeout(timer)
  }, [id])
  return request && openId === id ? <LoginForm key={id} request={request} /> : null
}

function LoginForm({ request }: { request: VaultRequest }) {
  const { t } = useI18n()
  const dialog = useRef<HTMLDialogElement>(null), first = useRef<HTMLInputElement>(null), secret = useRef<HTMLInputElement>(null)
  const [label, setLabel] = useState(request.label), [domains, setDomains] = useState(request.domains.join(', '))
  const [username, setUsername] = useState(request.username ?? ''), [password, setPassword] = useState(''), [totpSecret, setTotpSecret] = useState('')
  const [allowSubdomains, setAllowSubdomains] = useState(true)
  const [visible, setVisible] = useState(false), [saving, setSaving] = useState(false), [error, setError] = useState('')

  useEffect(() => {
    const element = dialog.current, before = document.activeElement as HTMLElement | null
    element?.showModal()
    ;(request.username ? secret : first).current?.focus({ preventScroll: true })
    void api.vaultFocus().catch(() => undefined)
    return () => { if (element?.open) element.close?.(); before?.focus?.({ preventScroll: true }) }
  }, [])

  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (saving) return
    setSaving(true); setError('')
    try {
      const entry = await api.vaultAnswer(request.id, {
        username, password, allowSubdomains, label, domains, ...(totpSecret.trim() ? { totpSecret: totpSecret.trim() } : {})
      })
      toast(t(`Identifiant enregistré : ${entry.label}. L’agent continue.`, `Login saved: ${entry.label}. The agent continues.`), 'info')
    } catch (e) { setError(ipcErrorText(e)); setSaving(false) }
  }
  const dismiss = () => { if (!saving) void api.vaultDismiss(request.id).catch(e => setError(ipcErrorText(e))) }

  return (
    <dialog ref={dialog} className="work-dialog vault-request" aria-labelledby="vault-request-title" data-testid="vault-request"
      onCancel={e => { e.preventDefault(); dismiss() }}>
      <form onSubmit={e => void save(e)}>
        <header>
          <IconKey width={16} height={16} aria-hidden="true" />
          <h2 id="vault-request-title">{label || request.label}</h2>
          <span className="vault-domain-pill mono" data-testid="vault-request-site">{domains}</span>
        </header>
        <div className="vault-request-body">
          <p className="vault-request-why">
            {t('Demandé par', 'Requested by')} <strong>{request.conversationTitle}</strong>
            {request.reason && <span>{request.reason}</span>}
          </p>
          <label className="vault-field">
            {t('Identifiant / Email', 'Username / Email')}
            <input ref={first} className="field" name="apex-login" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
              value={username} onChange={e => setUsername(e.target.value)} />
          </label>
          <label className="vault-field">
            {t('Mot de passe', 'Password')}
            <span className="vault-secret-input">
              <input ref={secret} className="field mono" type={visible ? 'text' : 'password'} name="apex-password" required autoComplete="new-password"
                value={password} onChange={e => setPassword(e.target.value)} />
              <button type="button" className="btn small" aria-label={visible ? t('Masquer', 'Hide') : t('Afficher', 'Show')} onClick={() => setVisible(v => !v)}>
                {visible ? <IconEyeOff width={13} height={13} /> : <IconEye width={13} height={13} />}
              </button>
            </span>
          </label>
          <details>
            <summary>{t('Nom, site et code 2FA', 'Name, site and 2FA code')}</summary>
            <div className="vault-request-more">
              <label className="vault-field">
                {t('Nom', 'Name')}
                <input className="field" maxLength={120} value={label} onChange={e => setLabel(e.target.value)} />
              </label>
              <label className="vault-field">
                {t('Site', 'Site')}
                <input className="field" value={domains} onChange={e => setDomains(e.target.value)} />
              </label>
              <label className="vault-field">
                {t('Secret 2FA / TOTP (facultatif)', '2FA / TOTP secret (optional)')}
                <input className="field mono" autoComplete="off" spellCheck={false} value={totpSecret} onChange={e => setTotpSecret(e.target.value)} />
              </label>
              <ToggleRow small checked={allowSubdomains} onChange={setAllowSubdomains}>
                {t('Autoriser aussi les sous-domaines du site', 'Also allow the site’s subdomains')}
              </ToggleRow>
            </div>
          </details>
          {error && <div className="notice error" role="alert">{error}</div>}
          <p className="muted small">{t('Chiffré sur ce Mac. L’agent se connecte sans jamais voir ton mot de passe.', 'Encrypted on this Mac. The agent signs in without ever seeing your password.')}</p>
        </div>
        <footer>
          <button type="button" className="btn small" disabled={saving} onClick={dismiss}>{t('Pas maintenant', 'Not now')}</button>
          <button type="submit" className="btn small primary" disabled={saving}>{saving ? t('Enregistrement…', 'Saving…') : t('Enregistrer', 'Save')}</button>
        </footer>
      </form>
    </dialog>
  )
}
