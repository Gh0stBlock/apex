import { useState } from 'react'
import { LOAD_MAX_CONVERSATIONS, loadMargin, type LoadSettings } from '../../../shared/loadManager'
import { useI18n } from '../i18n'
import { api, saveLoadManagerSettings, useApp } from '../store'
import { ipcErrorText } from './ui'
import './load-manager.css'

function programName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

function originLabel(origin: string | null): string | null {
  if (!origin) return null
  return origin.replace(/^https?:\/\//, '').replace(/^git@([^:]+):/, '$1/').replace(/\.git$/, '')
}

/** Saved on Enter or when the field is left: a value half typed is never applied. */
function NumberField({ id, value, min, max, disabled, save }: { id: string; value: number; min: number; max: number; disabled: boolean; save: (next: number) => Promise<unknown> }) {
  const [draft, setDraft] = useState<string | null>(null)
  const commit = () => {
    const next = Math.round(Number(draft))
    const valid = draft !== null && draft.trim() !== '' && Number.isFinite(next) && next >= min && next <= max && next !== value
    // The typed number stays visible until the answer, then the real setting shows again.
    if (valid) void save(next).finally(() => setDraft(null))
    else setDraft(null)
  }
  return <input id={id} type="number" className="lm-number" min={min} max={max} step={1} value={draft ?? String(value)} disabled={disabled}
    onChange={e => setDraft(e.target.value)} onBlur={commit} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }} />
}

export function LoadManagerSettings({ embedded = false, disabled = false }: { embedded?: boolean; disabled?: boolean } = {}) {
  const { t } = useI18n()
  const prefs = useApp(s => s.prefs)
  const view = useApp(s => s.loadManager)
  const settings: LoadSettings = prefs?.loadManager ?? {}

  const cores = view?.mac.cores
  const defaultMargin = cores ? loadMargin(cores) : 2
  const maxMargin = cores ? Math.max(0, cores - 1) : 64
  const marginValue = settings.margin ?? defaultMargin
  const maxConvValue = settings.maxConversations ?? LOAD_MAX_CONVERSATIONS
  const allowed = settings.allowedProjects ?? []

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const run = async (work: () => Promise<unknown>) => {
    if (disabled || busy) return
    setBusy(true)
    setError(null)
    try { await work() } catch (err) { setError(ipcErrorText(err)) } finally { setBusy(false) }
  }
  const apply = (patch: Partial<LoadSettings>) => run(() => saveLoadManagerSettings(patch))

  const removeProject = (folder: string) => {
    const next = allowed.filter(item => item.folder !== folder)
    void apply({ allowedProjects: next })
  }

  const content = (
    <>
      {!embedded && <h3>Load Manager</h3>}

      <div className="lm-setting-row">
        <div className="lm-setting-copy">
          <label className="lm-setting-label" htmlFor="lm-margin">{t('Marge gardée libre sur ce Mac (cœurs)', 'Margin kept free on this Mac (cores)')}</label>
          <span className="lm-setting-hint">
            {cores
              ? t(`Par défaut : ${defaultMargin} sur ${cores} cœurs (un cinquième).`, `Default: ${defaultMargin} of ${cores} cores (one fifth).`)
              : t('Par défaut : un cinquième des cœurs (au moins 1).', 'Default: one fifth of cores (at least 1).')}
          </span>
        </div>
        <div className="lm-setting-control">
          <NumberField id="lm-margin" value={marginValue} min={0} max={maxMargin} disabled={disabled || busy} save={margin => apply({ margin })} />
          {settings.margin !== undefined && (
            <button type="button" className="btn small" disabled={disabled || busy} onClick={() => void apply({ margin: undefined })}>
              {t('Par défaut', 'Reset')}
            </button>
          )}
        </div>
      </div>

      <div className="lm-setting-row">
        <div className="lm-setting-copy">
          <label className="lm-setting-label" htmlFor="lm-max-conv">{t('Conversations déléguées en parallèle (max)', 'Delegated conversations active at once (max)')}</label>
          <span className="lm-setting-hint">
            {t(`Par défaut : ${LOAD_MAX_CONVERSATIONS}. Jamais en dessous de 4, réduit automatiquement si ce Mac est chargé.`, `Default: ${LOAD_MAX_CONVERSATIONS}. Never under 4; lowered automatically while this Mac is busy.`)}
          </span>
        </div>
        <div className="lm-setting-control">
          <NumberField id="lm-max-conv" value={maxConvValue} min={4} max={LOAD_MAX_CONVERSATIONS} disabled={disabled || busy} save={maxConversations => apply({ maxConversations })} />
        </div>
      </div>

      <div className="lm-setting-row">
        <div className="lm-setting-copy">
          <span className="lm-setting-label">{t('Connecteur de machines distantes', 'Remote machine connector')}</span>
          <span className="lm-setting-hint">
            {settings.connector
              ? t('Apex utilise les machines déjà démarrées. Il n’en démarre aucune.', 'Apex uses machines that already run. It never starts one.')
              : t('Par défaut : aucun (tout tourne sur ce Mac, chacun son tour).', 'Default: none (everything runs on this Mac, in turn).')}
          </span>
        </div>
        <div className="lm-setting-control">
          <span className="lm-connector-name" title={settings.connector ?? undefined}>
            {settings.connector ? programName(settings.connector) : t('Aucun', 'None')}
          </span>
          <button type="button" className="btn small" disabled={disabled || busy} onClick={() => void run(() => api.loadManagerChooseConnector())}>
            {settings.connector ? t('Remplacer…', 'Replace…') : t('Choisir…', 'Choose…')}
          </button>
          {settings.connector && (
            <button type="button" className="btn small" disabled={disabled || busy} onClick={() => void apply({ connector: undefined })}>
              {t('Retirer', 'Remove')}
            </button>
          )}
        </div>
      </div>

      <div className="lm-setting-copy">
        <span className="lm-setting-label">{t('Projets autorisés à quitter ce Mac', 'Projects allowed to leave this Mac')}</span>
        <span className="lm-setting-hint">
          {t(
            'Par défaut : aucun (tous les projets restent sur ce Mac). Autorise de nouveaux projets un par un depuis Activité > Load Manager.',
            'Default: none (every project stays on this Mac). Allow additional projects one at a time from Activity > Load Manager.'
          )}
        </span>
        {allowed.length > 0 && (
          <ul className="lm-projects" data-load-projects="allowed">
            {allowed.map(item => {
              const name = programName(item.folder)
              const remote = originLabel(item.origin)
              return (
                <li key={item.folder} className="lm-project-item">
                  <div className="lm-setting-copy">
                    <span className="lm-project-name" title={name}>{name}</span>
                    {remote && <span className="lm-project-origin" title={remote}>{remote}</span>}
                  </div>
                  <button type="button" className="btn small" disabled={disabled || busy} onClick={() => removeProject(item.folder)}>
                    {t('Retirer', 'Remove')}
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {error && <p className="module-error" role="alert">{error}</p>}
    </>
  )

  return embedded
    ? <div className="lm-settings" id="loadManager-settings">{content}</div>
    : <section className="security lm-settings" id="loadManager-settings">{content}</section>
}
