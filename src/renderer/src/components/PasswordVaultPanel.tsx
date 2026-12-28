import { useCallback, useEffect, useState } from 'react'
import {
  generateVaultPassword,
  type VaultEntrySummary,
  type VaultRevealResult,
  type VaultStatus
} from '../../../shared/passwordVault'
import { useI18n } from '../i18n'
import { api, toast, useApp } from '../store'
import { relative } from '../util'
import { IconCopy, IconEye, IconEyeOff, IconKey, IconPlus, IconShield } from './icons'
import { errorText, ToggleRow } from './ui'
import './password-vault.css'

interface FormDraft {
  id: string | null
  label: string
  domains: string
  username: string
  password: string
  totpSecret: string
  loginUrl: string
  notes: string
  allowSubdomains: boolean
}

const EMPTY_DRAFT: FormDraft = {
  id: null,
  label: '',
  domains: '',
  username: '',
  password: '',
  totpSecret: '',
  loginUrl: '',
  notes: '',
  allowSubdomains: true
}

export function PasswordVaultPanel() {
  const { t, language } = useI18n()
  const vaultRevision = useApp(s => s.vaultRevision) ?? 0
  const [status, setStatus] = useState<VaultStatus>({ available: true, count: 0, touchIdAvailable: false })
  const [entries, setEntries] = useState<VaultEntrySummary[]>([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const [formOpen, setFormOpen] = useState(false)
  const [draft, setDraft] = useState<FormDraft>(EMPTY_DRAFT)
  const [showDraftPass, setShowDraftPass] = useState(false)
  const [saving, setSaving] = useState(false)
  const [importing, setImporting] = useState(false)
  const [revealed, setRevealed] = useState<Record<string, VaultRevealResult>>({})

  const load = useCallback(async () => {
    if (typeof api.vaultStatus !== 'function' || typeof api.vaultList !== 'function') {
      setLoading(false)
      return
    }
    try {
      const [nextStatus, nextEntries] = await Promise.all([api.vaultStatus(), api.vaultList()])
      if (nextStatus) setStatus(nextStatus)
      if (Array.isArray(nextEntries)) setEntries(nextEntries)
    } catch (error) {
      toast(errorText(error))
    } finally {
      setLoading(false)
    }
  }, [])

  // Each add, edit, removal or import raises the revision, so nothing else reads the vault again.
  useEffect(() => { void load() }, [load, vaultRevision])

  const filtered = query.trim()
    ? entries.filter(e => {
        const needle = query.trim().toLowerCase()
        return (
          e.label.toLowerCase().includes(needle) ||
          e.username.toLowerCase().includes(needle) ||
          e.domains.some(d => d.toLowerCase().includes(needle)) ||
          (e.notes?.toLowerCase().includes(needle) ?? false)
        )
      })
    : entries

  const startAdd = () => {
    setDraft(EMPTY_DRAFT)
    setShowDraftPass(false)
    setFormOpen(true)
  }

  const startEdit = (entry: VaultEntrySummary) => {
    setDraft({
      id: entry.id,
      label: entry.label,
      domains: entry.domains.join(', '),
      username: entry.username,
      password: '',
      totpSecret: '',
      loginUrl: entry.loginUrl ?? '',
      notes: entry.notes ?? '',
      allowSubdomains: entry.allowSubdomains
    })
    setShowDraftPass(false)
    setFormOpen(true)
  }

  const saveDraft = async (e: React.FormEvent) => {
    e.preventDefault()
    if (saving) return
    setSaving(true)
    try {
      const rawDomains = draft.domains.trim()
      const inferredUrl = !draft.loginUrl.trim() && /^https?:\/\//i.test(rawDomains.split(/[\n,;]+/)[0]?.trim() ?? '')
        ? rawDomains.split(/[\n,;]+/)[0].trim()
        : draft.loginUrl.trim()
      if (draft.id) {
        await api.vaultUpdate(draft.id, {
          label: draft.label,
          domains: rawDomains,
          username: draft.username,
          ...(draft.password ? { password: draft.password } : {}),
          ...(draft.totpSecret.trim() ? { totpSecret: draft.totpSecret.trim() } : {}),
          loginUrl: inferredUrl || null,
          notes: draft.notes.trim() || null,
          allowSubdomains: draft.allowSubdomains
        })
        setRevealed(prev => { const next = { ...prev }; delete next[draft.id!]; return next })
        toast(t('Identifiant mis à jour.', 'Login updated.'), 'info')
      } else {
        await api.vaultAdd({
          label: draft.label,
          domains: rawDomains,
          username: draft.username,
          password: draft.password,
          ...(draft.totpSecret.trim() ? { totpSecret: draft.totpSecret.trim() } : {}),
          ...(inferredUrl ? { loginUrl: inferredUrl } : {}),
          ...(draft.notes.trim() ? { notes: draft.notes.trim() } : {}),
          allowSubdomains: draft.allowSubdomains
        })
        toast(t('Identifiant enregistré dans le coffre.', 'Login saved to vault.'), 'info')
      }
      setDraft(EMPTY_DRAFT)
      setFormOpen(false)
    } catch (error) {
      toast(errorText(error))
    } finally {
      setSaving(false)
    }
  }

  const toggleReveal = async (id: string) => {
    if (revealed[id]) {
      setRevealed(prev => { const next = { ...prev }; delete next[id]; return next })
      return
    }
    try {
      const secret = await api.vaultReveal(id)
      setRevealed(prev => ({ ...prev, [id]: secret }))
    } catch (error) {
      toast(errorText(error))
    }
  }

  const copyField = async (id: string, field: 'username' | 'password' | 'totp') => {
    try {
      const res = await api.vaultCopy(id, field)
      if (field === 'username') toast(t('Identifiant copié.', 'Username copied.'), 'info')
      else if (field === 'totp' && res.totp) toast(t(`Code 2FA ${res.totp.code} copié (${res.totp.remainingSeconds} s).`, `2FA code ${res.totp.code} copied (${res.totp.remainingSeconds}s).`), 'info')
      else toast(t(`Mot de passe copié (effacé dans ${res.autoClearSeconds} s).`, `Password copied (auto-clears in ${res.autoClearSeconds}s).`), 'info')
    } catch (error) {
      toast(errorText(error))
    }
  }

  const removeEntry = async (entry: VaultEntrySummary) => {
    const ok = window.confirm(
      language === 'en'
        ? `Delete saved login "${entry.label}" (${entry.username || entry.domains[0]}) from this Mac?`
        : `Supprimer l’identifiant « ${entry.label} » (${entry.username || entry.domains[0]}) de ce Mac ?`
    )
    if (!ok) return
    try {
      // Already gone: nothing changed for the main process to announce, so this list is the one to refresh.
      if (!await api.vaultRemove(entry.id)) await load()
      setRevealed(prev => { const next = { ...prev }; delete next[entry.id]; return next })
    } catch (error) {
      toast(errorText(error))
    }
  }

  const importCsv = async () => {
    if (importing || typeof api.vaultImportCsv !== 'function') return
    setImporting(true)
    try {
      const res = await api.vaultImportCsv()
      if (!res) return
      toast(
        t(
          `Import terminé : ${res.imported} ajouté(s), ${res.updated} mis à jour, ${res.skipped} ignoré(s). Pense à supprimer le fichier CSV en clair.`,
          `Import done: ${res.imported} added, ${res.updated} updated, ${res.skipped} skipped. Delete the plaintext CSV file afterwards.`
        ),
        'info'
      )
    } catch (error) {
      toast(errorText(error))
    } finally {
      setImporting(false)
    }
  }

  return (
    <section className="vault-panel" data-testid="password-vault-panel">
      <div className="vault-header">
        <h3>{t('Coffre de mots de passe', 'Password vault')}</h3>
        <div className="vault-header-actions">
          <button type="button" className="btn small" disabled={importing || !status.available} onClick={() => void importCsv()}>
            {importing ? t('Import…', 'Importing…') : t('Importer CSV', 'Import CSV')}
          </button>
          <button type="button" className="btn small primary" disabled={!status.available} onClick={startAdd} data-testid="vault-add-btn">
            <IconPlus width={13} height={13} aria-hidden="true" /> {t('Ajouter', 'Add login')}
          </button>
        </div>
      </div>

      <div className="vault-security-note" role="note">
        <IconShield width={15} height={15} aria-hidden="true" />
        <div>
          {t(
            'Clé maître protégée par le Trousseau macOS, entrées chiffrées en AES-256-GCM liées au domaine. Les agents se connectent directement dans le navigateur intégré sans jamais voir tes mots de passe ni tes secrets 2FA.',
            'Master key sealed in macOS Keychain, entries encrypted with domain-bound AES-256-GCM. Agents sign in directly inside the integrated browser without ever seeing your passwords or 2FA seeds.'
          )}
          {status.touchIdAvailable && (
            <> {t('Touch ID protège l’affichage et la copie manuelle.', 'Touch ID protects revealing and copying secrets.')}</>
          )}
        </div>
      </div>

      {!status.available && (
        <div className="notice error" role="alert">
          {status.reason || t('Le chiffrement Trousseau macOS est indisponible.', 'macOS Keychain encryption is unavailable.')}
        </div>
      )}

      {formOpen && (
        <form className="vault-form" onSubmit={e => void saveDraft(e)} data-testid="vault-entry-form">
          <h4 className="vault-form-title">
            {draft.id ? t('Modifier l’identifiant', 'Edit login') : t('Nouvel identifiant', 'New login')}
          </h4>
          <div className="vault-form-grid">
            <label className="vault-field">
              {t('Domaine ou URL du site', 'Site domain or URL')}
              <input
                className="field"
                required
                data-testid="vault-input-domains"
                placeholder="vercel.com, github.com"
                value={draft.domains}
                onChange={e => setDraft(d => ({ ...d, domains: e.target.value }))}
              />
            </label>
            <label className="vault-field">
              {t('Nom (facultatif)', 'Label (optional)')}
              <input
                className="field"
                data-testid="vault-input-label"
                placeholder="Vercel"
                value={draft.label}
                onChange={e => setDraft(d => ({ ...d, label: e.target.value }))}
              />
            </label>
            <label className="vault-field">
              {t('Identifiant / Email', 'Username / Email')}
              <input
                className="field"
                data-testid="vault-input-username"
                placeholder="name@example.com"
                value={draft.username}
                onChange={e => setDraft(d => ({ ...d, username: e.target.value }))}
              />
            </label>
            <label className="vault-field">
              {draft.id ? t('Nouveau mot de passe (vide = inchangé)', 'New password (blank = keep)') : t('Mot de passe', 'Password')}
              <div className="vault-secret-input">
                <input
                  className="field mono"
                  type={showDraftPass ? 'text' : 'password'}
                  data-testid="vault-input-password"
                  autoComplete="new-password"
                  placeholder={draft.id ? '••••••••••••' : ''}
                  value={draft.password}
                  onChange={e => setDraft(d => ({ ...d, password: e.target.value }))}
                />
                <button
                  type="button"
                  className="btn small"
                  aria-label={showDraftPass ? t('Masquer', 'Hide') : t('Afficher', 'Show')}
                  onClick={() => setShowDraftPass(v => !v)}
                >
                  {showDraftPass ? <IconEyeOff width={13} height={13} /> : <IconEye width={13} height={13} />}
                </button>
                <button
                  type="button"
                  className="btn small"
                  data-testid="vault-generate-btn"
                  onClick={() => { setDraft(d => ({ ...d, password: generateVaultPassword(20) })); setShowDraftPass(true) }}
                >
                  {t('Générer', 'Generate')}
                </button>
              </div>
            </label>
            <label className="vault-field">
              {t('Secret 2FA / TOTP (facultatif)', '2FA / TOTP secret (optional)')}
              <input
                className="field mono"
                data-testid="vault-input-totp"
                placeholder="JBSW Y3DP EHPK 3PXP ou otpauth://..."
                value={draft.totpSecret}
                onChange={e => setDraft(d => ({ ...d, totpSecret: e.target.value }))}
              />
            </label>
            <label className="vault-field">
              {t('URL de connexion (facultatif)', 'Login URL (optional)')}
              <input
                className="field"
                data-testid="vault-input-url"
                placeholder="https://vercel.com/login"
                value={draft.loginUrl}
                onChange={e => setDraft(d => ({ ...d, loginUrl: e.target.value }))}
              />
            </label>
            <label className="vault-field full">
              {t('Note pour l’agent (non secrète, facultatif)', 'Agent note (non-secret, optional)')}
              <input
                className="field"
                data-testid="vault-input-notes"
                placeholder={t('Ex. Cliquer sur « Continue with Email »', 'e.g. Click "Continue with Email"')}
                value={draft.notes}
                onChange={e => setDraft(d => ({ ...d, notes: e.target.value }))}
              />
            </label>
          </div>
          <ToggleRow small checked={draft.allowSubdomains} onChange={allowSubdomains => setDraft(d => ({ ...d, allowSubdomains }))}>
            {t('Autoriser aussi les sous-domaines (ex. app.site.com pour site.com)', 'Also match subdomains (e.g. app.site.com for site.com)')}
          </ToggleRow>
          <div className="vault-form-actions">
            <button type="button" className="btn small" onClick={() => { setFormOpen(false); setDraft(EMPTY_DRAFT) }}>
              {t('Annuler', 'Cancel')}
            </button>
            <button type="submit" className="btn small primary" disabled={saving} data-testid="vault-save-btn">
              {saving ? t('Enregistrement…', 'Saving…') : t('Enregistrer', 'Save')}
            </button>
          </div>
        </form>
      )}

      {entries.length > 0 && (
        <div className="vault-search-row">
          <input
            className="field"
            type="search"
            aria-label={t('Rechercher dans le coffre', 'Search vault')}
            placeholder={t('Filtrer par site, domaine ou identifiant…', 'Filter by site, domain or username…')}
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
        </div>
      )}

      {loading ? (
        <p className="muted small">{t('Chargement…', 'Loading…')}</p>
      ) : filtered.length === 0 ? (
        <div className="vault-empty">
          <IconKey width={18} height={18} aria-hidden="true" />
          <p>
            {entries.length === 0
              ? t(
                  'Aucun identifiant enregistré. Ajoute tes sites ici (ou importe un CSV Apple Passwords / Chrome / KeePassXC) pour que le navigateur intégré et tes agents s’y connectent directement.',
                  'No logins saved yet. Add your sites here (or import an Apple Passwords / Chrome / KeePassXC CSV) so the integrated browser and your agents can sign in directly.'
                )
              : t('Aucun résultat pour cette recherche.', 'No entries match your search.')}
          </p>
        </div>
      ) : (
        <div className="vault-list">
          {filtered.map(entry => {
            const secret = revealed[entry.id]
            return (
              <div key={entry.id} className="vault-card" data-vault-entry={entry.id}>
                <div className="vault-card-head">
                  <div className="vault-card-meta">
                    <div className="vault-card-title-row">
                      <strong>{entry.label}</strong>
                      {entry.hasTotp && <span className="vault-badge">2FA</span>}
                      {entry.savedBy && <span className="muted small">{t('Ajouté par un agent', 'Added by an agent')}</span>}
                      {entry.lastUsedAt && (
                        <span className="muted small">{t('Utilisé', 'Used')} {relative(entry.lastUsedAt)}</span>
                      )}
                    </div>
                    <div className="vault-domains">
                      {entry.domains.map(domain => (
                        <span key={domain} className="vault-domain-pill mono">{domain}</span>
                      ))}
                    </div>
                    {entry.username && (
                      <div className="vault-username-row">
                        <span className="mono">{entry.username}</span>
                        <button
                          type="button"
                          className="btn small"
                          title={t('Copier l’identifiant', 'Copy username')}
                          onClick={() => void copyField(entry.id, 'username')}
                        >
                          <IconCopy width={11} height={11} />
                        </button>
                      </div>
                    )}
                    {entry.notes && <span className="muted small">{entry.notes}</span>}
                  </div>
                  <div className="vault-card-actions">
                    {entry.hasPassword && (
                      <button type="button" className="btn small" onClick={() => void copyField(entry.id, 'password')}>
                        <IconCopy width={12} height={12} /> {t('Mot de passe', 'Password')}
                      </button>
                    )}
                    {entry.hasTotp && (
                      <button type="button" className="btn small" onClick={() => void copyField(entry.id, 'totp')}>
                        {t('Code 2FA', '2FA code')}
                      </button>
                    )}
                    <button type="button" className="btn small" onClick={() => void toggleReveal(entry.id)}>
                      {secret ? t('Masquer', 'Hide') : t('Afficher', 'Reveal')}
                    </button>
                    <button type="button" className="btn small" onClick={() => startEdit(entry)}>
                      {t('Modifier', 'Edit')}
                    </button>
                    <button type="button" className="btn small danger" onClick={() => void removeEntry(entry)}>
                      {t('Supprimer', 'Delete')}
                    </button>
                  </div>
                </div>
                {secret && (
                  <div className="vault-revealed" data-testid={`vault-revealed-${entry.id}`}>
                    <div className="vault-revealed-row">
                      <span className="muted">{t('Mot de passe :', 'Password:')}</span>
                      <code className="mono">{secret.password || '-'}</code>
                    </div>
                    {secret.totp && (
                      <div className="vault-revealed-row">
                        <span className="muted">{t('Code 2FA actuel :', 'Current 2FA code:')}</span>
                        <code className="mono">{secret.totp.code} ({secret.totp.remainingSeconds} s)</code>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
