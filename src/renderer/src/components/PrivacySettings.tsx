import { useEffect, useState } from 'react'
import { CORE_CONFIG } from '../../../core/config'
import { DEFAULT_TELEMETRY_PREFS, type TelemetryPrefs, type TelemetryPreview, type TelemetryStateView } from '../../../shared/telemetry'
import { useI18n } from '../i18n'
import { api, toast } from '../store'
import { errorText, ToggleRow } from './ui'
import './privacy-settings.css'

const FALLBACK_STATE: TelemetryStateView = {
  prefs: { ...DEFAULT_TELEMETRY_PREFS },
  officialBuild: CORE_CONFIG.officialBuild,
  dntEnabled: false,
  apexTelemetryDisabled: false,
  envBlocked: false,
  endpoint: CORE_CONFIG.telemetryEndpoint,
  log: []
}

export function PrivacySettings() {
  const { t } = useI18n()
  const [state, setState] = useState<TelemetryStateView>(FALLBACK_STATE)
  const [preview, setPreview] = useState<TelemetryPreview | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let active = true
    if (typeof api.telemetryState === 'function') {
      void api.telemetryState().then(next => { if (active && next) setState(next) }).catch(() => undefined)
    }
    return () => { active = false }
  }, [])

  const loadPreview = async () => {
    if (typeof api.telemetryPreview !== 'function') return
    try { setPreview(await api.telemetryPreview()) } catch (error) { toast(errorText(error)) }
  }

  const updatePref = async (patch: Partial<TelemetryPrefs>) => {
    setSaving(true)
    setState(s => ({ ...s, prefs: { ...s.prefs, ...patch } }))
    try {
      if (typeof api.telemetrySetPrefs === 'function') {
        const next = await api.telemetrySetPrefs(patch)
        if (next) setState(next)
      }
      if (previewOpen) await loadPreview()
    } catch (error) { toast(errorText(error)) }
    finally { setSaving(false) }
  }

  const { prefs, envBlocked, dntEnabled, apexTelemetryDisabled, officialBuild, log } = state
  const envFlags = [dntEnabled && 'DO_NOT_TRACK=1', apexTelemetryDisabled && 'APEX_TELEMETRY=0'].filter(Boolean).join(' & ')
  const toggles: { key: keyof TelemetryPrefs; testId: string; checked: boolean; disabled: boolean; title: [string, string]; sub: [string, string] }[] = [
    { key: 'updateCheckEnabled', testId: 'toggle-update-check', checked: prefs.updateCheckEnabled, disabled: saving, title: ['Vérifier les mises à jour automatiquement', 'Check for updates automatically'], sub: ['Une requête par jour contenant la version d’Apex et le type de Mac.', 'One daily check carrying your Apex version and Mac architecture.'] },
    { key: 'anonymousInstallCount', testId: 'toggle-anonymous-count', checked: prefs.anonymousInstallCount && !envBlocked, disabled: saving || envBlocked || !prefs.updateCheckEnabled, title: ['Compter cette installation active anonymement', 'Count active install anonymously'], sub: ['Ajoute 3 booléens locaux (jour/semaine/mois) et le mois d’installation, sans aucun ID.', 'Adds 3 local day/week/month flags and install month, with zero identifier.'] },
    { key: 'usageSummaryOptIn', testId: 'toggle-usage-summary', checked: prefs.usageSummaryOptIn && !envBlocked, disabled: saving || envBlocked, title: ['Partager un résumé d’usage anonyme', 'Share anonymous usage summary'], sub: ['Optionnel (désactivé par défaut) : fournisseurs, modules actifs et ordres de grandeur.', 'Opt-in (off by default): providers, active modules and coarse usage buckets.'] },
    { key: 'silenceEngineTelemetry', testId: 'toggle-engine-telemetry', checked: prefs.silenceEngineTelemetry, disabled: saving, title: ['Limiter aussi la télémétrie des moteurs IA', 'Limit AI engine telemetry'], sub: ['Passe DISABLE_TELEMETRY=1 et les opt-outs documentés aux moteurs locaux.', 'Passes DISABLE_TELEMETRY=1 and documented opt-outs to local AI engines.'] }
  ]

  return (
    <section className="security privacy-settings" data-testid="privacy-settings">
      <h3>{t('Confidentialité & télémétrie', 'Privacy & telemetry')}</h3>
      <p className="muted small">{t('Aucun identifiant persistant, aucune adresse IP conservée, aucun SDK tiers. Vos prompts, code, fichiers et comptes ne quittent jamais votre Mac sauf vers le fournisseur d’IA choisi.', 'Zero persistent identifiers, no IP addresses stored, no third-party SDKs. Your prompts, code, files and accounts never leave your Mac except to the AI provider you chose.')}</p>
      {envBlocked && (
        <div className="privacy-banner dnt" role="status" data-testid="privacy-dnt-notice">
          {t(`Remplacement par variable d’environnement actif (${envFlags}) : aucun comptage ni résumé d’usage n’est envoyé.`, `Environment override active (${envFlags}): counting flags and usage summaries are disabled.`)}
        </div>
      )}
      {!officialBuild && (
        <div className="privacy-banner" role="note" data-testid="privacy-fork-notice">
          {t('Build source / fork détecté (OFFICIAL_BUILD=false) : aucune donnée de télémétrie n’est envoyée sur le réseau.', 'Source / fork build detected (OFFICIAL_BUILD=false): no telemetry requests are sent over the network.')}
        </div>
      )}
      <div className="privacy-toggles">
        {toggles.map(row => (
          <ToggleRow key={row.key} small data-testid={row.testId} checked={row.checked} disabled={row.disabled} onChange={checked => void updatePref({ [row.key]: checked })}>
            {t(...row.title)}
            <span className="privacy-toggle-sub">{t(...row.sub)}</span>
          </ToggleRow>
        ))}
      </div>

      <details className="privacy-details" data-testid="privacy-json-preview" onToggle={e => { const open = (e.currentTarget as HTMLDetailsElement).open; setPreviewOpen(open); if (open) void loadPreview() }}>
        <summary>{t('Aperçu exact du JSON', 'Preview exact JSON')}</summary>
        {preview ? (
          <div>
            <p className="muted small" style={{ marginTop: 8 }}>{t('Tier 0 (vérification de mise à jour) :', 'Tier 0 (update check):')}</p>
            <pre className="privacy-json" data-testid="privacy-tier0-preview">GET {preview.tier0Url}</pre>
            <p className="muted small" style={{ marginTop: 8 }}>{t('Tier 1 (résumé opt-in uniquement) :', 'Tier 1 (opt-in summary only):')}</p>
            <pre className="privacy-json" data-testid="privacy-tier1-preview">{JSON.stringify(preview.tier1Payload, null, 2)}</pre>
          </div>
        ) : <p className="muted small" style={{ marginTop: 8 }}>{t('Chargement de l’aperçu…', 'Loading preview…')}</p>}
      </details>

      <details className="privacy-details" data-testid="privacy-log-history">
        <summary>{t('10 derniers envois', 'Last 10 payloads sent')} ({log.length})</summary>
        {log.length === 0 ? (
          <p className="muted small" style={{ marginTop: 8 }}>{t('Aucun envoi enregistré sur ce Mac.', 'No payloads have been sent from this Mac.')}</p>
        ) : (
          <ul className="privacy-log-list">
            {[...log].reverse().map((entry, idx) => (
              <li key={`${entry.at}-${idx}`} className="privacy-log-item">
                <div className="privacy-log-head"><strong>Tier {entry.tier}</strong><span>{entry.at}</span></div>
                <pre className="privacy-json">{JSON.stringify(entry.payload, null, 2)}</pre>
              </li>
            ))}
          </ul>
        )}
      </details>

      <div className="privacy-links">
        {([
          [CORE_CONFIG.docsUrls.privacy, 'PRIVACY.md'],
          [CORE_CONFIG.docsUrls.workerSource, t('Code source du Worker', 'Worker source')],
          [CORE_CONFIG.docsUrls.publicStats, t('Statistiques publiques', 'Public stats')]
        ] as const).map(([url, label]) => (
          <button key={url} type="button" className="btn small" onClick={() => void api.openExternal?.(url)}>{label} ↗</button>
        ))}
      </div>
    </section>
  )
}
