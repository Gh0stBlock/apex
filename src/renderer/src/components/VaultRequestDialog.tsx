import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import type { VaultRequest, VaultRequestAnswer } from '../../../shared/passwordVault'
import { useI18n } from '../i18n'
import { api, toast, useApp } from '../store'
import { IconEye, IconEyeOff, IconKey } from './icons'
import { ipcErrorText, ToggleRow } from './ui'
import './password-vault.css'
import './workbench.css'

/** The pop-up opens by itself: wait for a pause so it never catches what is being typed elsewhere. */
export const TYPING_PAUSE_MS = 1200
/** Same for a click already on its way when the one-click pop-up appears. */
export const CLICK_PAUSE_MS = 700

/** Login an agent asked for, typed or taken from the vault in one click. The main window shows every request, a detached window only its conversation's. */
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
  return request && openId === id ? <RequestDialog key={id} request={request} /> : null
}

function RequestDialog({ request }: { request: VaultRequest }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [typing, setTyping] = useState(!request.reuse), [saving, setSaving] = useState(false), [error, setError] = useState('')
  const { t } = useI18n()

  // Before the forms' own effects, which place the cursor in the open pop-up.
  useLayoutEffect(() => {
    const element = dialog.current, before = document.activeElement as HTMLElement | null
    element?.showModal()
    void api.vaultFocus().catch(() => undefined)
    return () => { if (element?.open) element.close?.(); before?.focus?.({ preventScroll: true }) }
  }, [])

  const answer = async (input: VaultRequestAnswer) => {
    if (saving) return
    setSaving(true); setError('')
    try {
      const entry = await api.vaultAnswer(request.id, input)
      toast(t(`Identifiant enregistré : ${entry.label}. L’agent continue.`, `Login saved: ${entry.label}. The agent continues.`), 'info')
    } catch (e) { setError(ipcErrorText(e)); setSaving(false) }
  }
  const dismiss = () => { if (!saving) void api.vaultDismiss(request.id).catch(e => setError(ipcErrorText(e))) }
  const form = { request, saving, error, answer, dismiss }

  return (
    <dialog ref={dialog} className="work-dialog vault-request" aria-labelledby="vault-request-title" data-testid="vault-request"
      onCancel={e => { e.preventDefault(); dismiss() }}>
      {typing ? <LoginForm {...form} /> : <ReuseForm {...form} onType={() => { setError(''); setTyping(true) }} />}
    </dialog>
  )
}

interface FormProps { request: VaultRequest; saving: boolean; error: string; answer: (input: VaultRequestAnswer) => Promise<void>; dismiss: () => void }

/** One click lets a saved password serve another site. Apex's own words say whose password goes where. */
function ReuseForm({ request, saving, error, answer, dismiss, onType }: FormProps & { onType: () => void }) {
  const { t } = useI18n(), title = useRef<HTMLHeadingElement>(null), [ready, setReady] = useState(false)
  const reuse = request.reuse!
  useEffect(() => {
    // Not the button: Return must not send a password by accident.
    title.current?.focus({ preventScroll: true })
    const timer = window.setTimeout(() => setReady(true), CLICK_PAUSE_MS)
    return () => window.clearTimeout(timer)
  }, [])
  return (
    <form onSubmit={e => e.preventDefault()}>
      <header>
        <IconKey width={16} height={16} aria-hidden="true" />
        <h2 id="vault-request-title" ref={title} tabIndex={-1}>{t('Utiliser un mot de passe du coffre', 'Use a saved password')}</h2>
      </header>
      <div className="vault-request-body">
        <p className="vault-request-reuse" data-testid="vault-request-reuse">
          {t('Utiliser le mot de passe de', 'Use the password of')} <strong>{reuse.label}</strong>{reuse.username && ` (${reuse.username})`} {t('pour', 'for')} <strong className="mono">{request.domains[0]}</strong>{t(' ?', '?')}
        </p>
        <Why request={request} />
        {error && <div className="notice error" role="alert">{error}</div>}
        <p className="muted small">{t('Accepte seulement si tu connais ce site : il recevra ce mot de passe. L’agent ne le voit jamais.', 'Accept only if you know this site: it will receive this password. The agent never sees it.')}</p>
      </div>
      <footer>
        <button type="button" className="work-link" disabled={saving} onClick={onType}>{t('Taper un autre mot de passe', 'Type another password')}</button>
        <button type="button" className="btn small" disabled={saving} onClick={dismiss}>{t('Pas maintenant', 'Not now')}</button>
        <button type="button" className="btn small primary" disabled={saving || !ready} onClick={() => void answer({ reuse: reuse.entryId })}>
          {saving ? t('Enregistrement…', 'Saving…') : t('Utiliser ce mot de passe', 'Use this password')}
        </button>
      </footer>
    </form>
  )
}

function Why({ request }: { request: VaultRequest }) {
  const { t } = useI18n()
  return (
    <p className="vault-request-why">
      {t('Demandé par', 'Requested by')} <strong>{request.conversationTitle}</strong>
      {request.reason && <span>{request.reason}</span>}
    </p>
  )
}

function LoginForm({ request, saving, error, answer, dismiss }: FormProps) {
  const { t } = useI18n()
  const first = useRef<HTMLInputElement>(null), secret = useRef<HTMLInputElement>(null)
  const [label, setLabel] = useState(request.label), [domains, setDomains] = useState(request.domains.join(', '))
  const [username, setUsername] = useState(request.username ?? ''), [password, setPassword] = useState(''), [totpSecret, setTotpSecret] = useState('')
  const [allowSubdomains, setAllowSubdomains] = useState(true)
  const [visible, setVisible] = useState(false)

  useEffect(() => { (request.username ? secret : first).current?.focus({ preventScroll: true }) }, [])

  const save = (event: FormEvent) => {
    event.preventDefault()
    void answer({ username, password, allowSubdomains, label, domains, ...(totpSecret.trim() ? { totpSecret: totpSecret.trim() } : {}) })
  }

  return (
    <form onSubmit={save}>
      <header>
        <IconKey width={16} height={16} aria-hidden="true" />
        <h2 id="vault-request-title">{label || request.label}</h2>
        <span className="vault-domain-pill mono" data-testid="vault-request-site">{domains}</span>
      </header>
      <div className="vault-request-body">
        <Why request={request} />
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
  )
}
