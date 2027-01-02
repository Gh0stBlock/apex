import { useState } from 'react'
import { ANTIGRAVITY_HELP, ANTIGRAVITY_REMOTE } from '../../../shared/antigravity'
import { ABLITERATION_CONSOLE } from '../../../shared/abliteration'
import { EXPERIENTIAL_CONSOLE } from '../../../shared/experiential'
import { GROK_CONSOLE, GROK_HELP, isGrokProvider } from '../../../shared/grok'
import { mergeConnectedTools, type AccountLocalTools, type AccountSetupCheck } from '../../../shared/onboarding'
import { isApiAccount, providerOf, PROVIDER_LABELS, type Account } from '../../../shared/types'
import { useI18n } from '../i18n'
import { api, toast } from '../store'
import { errorText } from './ui'

export const CLAUDE_CLOUD_URL = 'https://claude.ai/code/onboarding?magic=env-setup'
export const CLAUDE_CONNECTORS_URL = 'https://claude.ai/settings/connectors'
export const CODEX_CLOUD_URL = 'https://chatgpt.com/codex/settings/environments'
export const CHATGPT_CONNECTORS_URL = 'https://chatgpt.com/#settings/Connectors'

const runAction = (p: Promise<unknown>) => void p.catch(e => toast(errorText(e)))

export interface AccountToolsViewProps {
  account: Account
  check?: AccountSetupCheck
  localInfo?: AccountLocalTools
  mode: 'drawer' | 'inline'
  busy?: boolean
  onInspect: () => Promise<void> | void
  onSelectCloud?: () => Promise<void> | void
}

/** Shared Cloud & MCP tools panel used in both AccountsPanel cards and SetupWizard. */
export function AccountToolsView({ account, check, localInfo, mode, busy = false, onInspect, onSelectCloud }: AccountToolsViewProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(mode === 'inline')
  const [scanning, setScanning] = useState(false)
  const provider = providerOf(account)
  const claude = provider === 'claude', codex = provider === 'codex', google = provider === 'antigravity', grok = isGrokProvider(provider), apiAccount = isApiAccount(account)
  const tools = mergeConnectedTools(check?.connectors, check?.localTools ?? localInfo?.localTools)
  const mcpPath = check?.mcpConfigPath ?? localInfo?.mcpConfigPath
  const cloudReady = claude && (check?.cloudAccess === 'verified' || !!account.cloudEnvId)
  const portal = google ? ANTIGRAVITY_REMOTE : provider === 'grok-api' ? GROK_CONSOLE : grok ? GROK_HELP : provider === 'experiential' ? EXPERIENTIAL_CONSOLE : provider === 'abliteration' ? ABLITERATION_CONSOLE : claude ? CLAUDE_CLOUD_URL : CODEX_CLOUD_URL

  const scan = async () => {
    if (scanning || busy) return
    setScanning(true)
    try { await onInspect() } finally { setScanning(false) }
  }

  const externalButtons: { label: string; url: string; requireLogin?: boolean }[] = claude
    ? [
        { label: mode === 'inline' ? t('Configurer le cloud dans le navigateur', 'Configure cloud in browser') : t('Cloud & GitHub', 'Cloud & GitHub'), url: CLAUDE_CLOUD_URL, requireLogin: true },
        { label: mode === 'inline' ? t('Connecter mes services', 'Connect my services') : t('Connecteurs (Slack, Gmail…)', 'Connectors (Slack, Gmail…)'), url: CLAUDE_CONNECTORS_URL }
      ]
    : codex
      ? [
          { label: t('Codex Cloud & GitHub', 'Codex Cloud & GitHub'), url: CODEX_CLOUD_URL, requireLogin: true },
          { label: t('Connecteurs ChatGPT', 'ChatGPT Connectors'), url: CHATGPT_CONNECTORS_URL }
        ]
      : google
        ? [
            { label: t('Google Remote Agents', 'Google Remote Agents'), url: ANTIGRAVITY_REMOTE, requireLogin: true },
            { label: t('Docs outils & ACP', 'Tools & ACP docs'), url: ANTIGRAVITY_HELP }
          ]
        : grok
          ? [
              { label: t('Console xAI', 'xAI Console'), url: GROK_CONSOLE },
              { label: t('Documentation Grok', 'Grok docs'), url: GROK_HELP }
            ]
          : [{ label: t('Ouvrir la configuration officielle', 'Open official configuration'), url: portal, requireLogin: true }]

  const actions = (
    <div className={mode === 'inline' ? 'setup-service-actions' : 'account-tools-actions'}>
      {externalButtons.map(b => (
        <button key={b.url} type="button" className="btn small" disabled={busy || (b.requireLogin && !account.loggedIn)} onClick={() => runAction(api.openExternal(b.url))}>
          {b.label} ↗
        </button>
      ))}
      {claude && onSelectCloud && typeof api.selectCloudEnvironment === 'function' && (
        <button type="button" className="btn small" disabled={busy || !account.loggedIn} onClick={() => void onSelectCloud()}>{t('Choisir l’env cloud', 'Choose cloud env')}</button>
      )}
      {mcpPath && typeof api.reveal === 'function' && (
        <button type="button" className="btn small" disabled={busy} onClick={() => runAction(api.reveal(mcpPath))}>
          {google ? 'mcp_config.json' : codex || grok ? 'config.toml' : t('Config MCP locale', 'Local MCP config')}
        </button>
      )}
      {mode === 'drawer' && (
        <button type="button" className="btn small" disabled={scanning || busy} onClick={() => void scan()}>
          {scanning ? t('Analyse…', 'Scanning…') : claude ? t('Analyser les outils', 'Scan tools') : t('Actualiser', 'Refresh')}
        </button>
      )}
    </div>
  )

  if (mode === 'inline') {
    return (
      <div className="account-tools-inline">
        <p className="small muted">
          {google
            ? t('Ouvre Remote Agents avec ton compte Google Ultra ou Pro et configure tes serveurs MCP locaux dans mcp_config.json.', 'Open Remote Agents with your Google Ultra or Pro account and configure local MCP servers in mcp_config.json.')
            : apiAccount
              ? t(`${PROVIDER_LABELS[provider]} héberge l’inférence ; les outils travaillent sur ce Mac.`, `${PROVIDER_LABELS[provider]} hosts inference; tools run on this Mac.`)
              : claude
                ? t('Configure le cloud Claude (GitHub) et tes connecteurs (Slack, Gmail, Notion) sur la page officielle de ton compte.', 'Configure Claude cloud (GitHub) and your connectors (Slack, Gmail, Notion) on your account’s official page.')
                : t('Configure les environnements Codex (GitHub) et tes connecteurs ChatGPT sur la page officielle OpenAI.', 'Configure Codex environments (GitHub) and ChatGPT connectors on OpenAI’s official page.')}
        </p>
        {actions}
        <div className="setup-status">
          <strong>{t('Vérification de l’accès', 'Access check')}</strong>
          <span>
            {!check ? t('Pas encore vérifié', 'Not checked yet')
              : google ? t('Compte Google connecté. Accès au projet à vérifier chez Google.', 'Google account connected. Verify project access in Remote Agents.')
                : apiAccount ? t('Clé et catalogue vérifiés', 'Key and catalog verified')
                  : check.cloudAccess === 'verified' ? t('Service cloud accessible', 'Cloud service reachable')
                    : check.cloudAccess === 'unsupported' ? t('Configuration chez le fournisseur', 'Configure with the provider')
                      : t('Accès à vérifier', 'Access needs checking')}
          </span>
          <button type="button" className="btn small" disabled={busy || scanning || !account.loggedIn} onClick={() => void scan()}>
            {scanning || busy ? t('Vérification…', 'Checking…') : t('Vérifier les connexions', 'Check connections')}
          </button>
        </div>
        {tools.length > 0 && <div className="account-tools-pills">{tools.map(name => <span key={name} className="tool-pill">{name}</span>)}</div>}
        {check?.cloudError && <p className="small muted">{t(check.cloudError)}</p>}
        {check?.connectorError && <p className="small muted">{t(check.connectorError)}</p>}
        <p className="small muted">{t('Cette vérification lit les accès du compte ; elle ne lance pas de tâche cloud. Tu peux configurer ces services plus tard.', 'This check reads account access; it does not start a cloud task. You can configure these services later.')}</p>
      </div>
    )
  }

  return (
    <div className="account-tools" data-testid={`account-tools-${account.id}`}>
      <div className="account-tools-summary">
        <span className="account-tools-label">{t('Outils & Cloud', 'Tools & Cloud')}</span>
        <div className="account-tools-pills">
          {claude && (
            <span className={`tool-pill${cloudReady ? '' : ' muted-pill'}`} title={account.cloudEnvId || undefined}>
              {account.cloudEnvId ? t('Cloud configuré', 'Cloud linked') : check?.cloudAccess === 'verified' ? t('Cloud prêt', 'Cloud ready') : t('Cloud', 'Cloud')}
            </span>
          )}
          {tools.map(name => <span key={name} className="tool-pill">{name}</span>)}
          {!tools.length && <span className="account-tools-empty">{claude && !check ? t('Connecteurs non vérifiés', 'Connectors not scanned') : t('Aucun outil externe détecté', 'No external tools detected')}</span>}
        </div>
        <button type="button" className="account-tools-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>{t('Configurer', 'Configure')} {open ? '▴' : '▾'}</button>
      </div>
      {open && (
        <div className="account-tools-drawer">
          <p className="muted small">
            {claude
              ? t('Connecte le cloud Claude (GitHub) et tes connecteurs (Slack, Gmail, Notion, Drive) sur ton compte, puis actualise ici.', 'Connect Claude cloud (GitHub) and your connectors (Slack, Gmail, Notion, Drive) on your account, then scan here.')
              : codex
                ? t('Configure les environnements Codex (GitHub), tes connecteurs ChatGPT ou tes serveurs MCP locaux dans config.toml.', 'Configure Codex cloud environments (GitHub), ChatGPT connectors, or local MCP servers in config.toml.')
                : grok
                  ? t('Configure tes serveurs MCP locaux Grok dans config.toml.', 'Configure local Grok MCP servers in config.toml.')
                  : t('Configure tes projets Google Remote Agents dans le cloud et tes serveurs MCP locaux dans mcp_config.json.', 'Configure Google Remote Agents projects in the cloud and local MCP servers in mcp_config.json.')}
          </p>
          {actions}
          {check?.cloudError && <div className="muted small">{t(check.cloudError)}</div>}
          {check?.connectorError && <div className="muted small">{t(check.connectorError)}</div>}
        </div>
      )}
    </div>
  )
}
