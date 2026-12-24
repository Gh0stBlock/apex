import { useMemo } from 'react'
import { accountMode, accountModel, defaultAccountMode, permissionModesFor } from '../../../shared/accountModels'
import { activeAccountCountsKey, isFullQuotaActive, loadManagerEnabled, parseActiveAccountCounts, routeProviderAccount, supportsAutoRouting } from '../../../shared/quota'
import { EFFORTS, isApiAccount, PERMISSION_MODES, providerOf, type AccountRouting, type Effort, type PermissionMode, type SessionSummary } from '../../../shared/types'
import { useI18n } from '../i18n'
import { useApp } from '../store'
import { EFFORT_LABELS, modelLabel } from '../util'
import { Badge } from './Badge'
import { IconGauge, IconPen, IconShield, IconShieldOff } from './icons'
import { Picker } from './Menu'
import { buildAccountPickerData, buildModelOptions, pickerValueFor } from './pickerOptions'

export interface AgentChatModelPatch {
  accountId?: string
  accountRouting?: AccountRouting
  model?: string
  effort?: Effort
  permissionMode?: PermissionMode
}

export function AgentChatPickers({ session, busy = false, onChange }: { session?: SessionSummary; busy?: boolean; onChange: (patch: AgentChatModelPatch) => void }) {
  const { t, language } = useI18n()
  const accounts = useApp(s => s.accounts) ?? []
  const prefs = useApp(s => s.prefs)
  const activeKey = useApp(s => loadManagerEnabled(s.prefs) ? activeAccountCountsKey(s.sessions ?? [], s.statuses, session?.id) : null)
  const activeAccounts = useMemo(() => parseActiveAccountCounts(activeKey), [activeKey])

  const defaultAccount = useMemo(() => {
    const eligible = accounts.filter(a => a.loggedIn && !isApiAccount(a))
    const preferred = prefs?.defaultAccountId ? eligible.find(a => a.id === prefs.defaultAccountId) : undefined
    return preferred ?? eligible[0] ?? accounts.find(a => a.loggedIn) ?? accounts[0]
  }, [accounts, prefs?.defaultAccountId])

  const rawAccountId = session?.accountId ?? defaultAccount?.id ?? null
  const rawAccount = accounts.find(a => a.id === rawAccountId) ?? defaultAccount
  const rawProvider = session?.provider ?? providerOf(rawAccount)
  const accountRouting: AccountRouting = ((session ? session.accountRouting : (supportsAutoRouting(rawProvider) ? 'auto' : 'manual')) === 'auto') && supportsAutoRouting(rawProvider) ? 'auto' : 'manual'
  const model = session?.model ?? accountModel(rawAccount, prefs?.defaultModel)
  const fullQuota = isFullQuotaActive(prefs)
  const activeRoute = accountRouting === 'auto' && supportsAutoRouting(rawProvider)
    ? routeProviderAccount(accounts, rawProvider, model, { preferredId: rawAccountId, includeBlocked: true, active: activeAccounts, stayOnPreferred: !!session, fullQuota })
    : undefined
  const account = accountRouting === 'auto' && (!session || !busy) ? activeRoute?.account ?? rawAccount : rawAccount
  const accountId = account?.id ?? rawAccountId
  const google = (session?.provider ?? account?.provider) === 'antigravity'
  const isCodex = providerOf(account) === 'codex'
  const apiAccount = isApiAccount(account)
  const effort = session?.effort ?? prefs?.defaultEffort ?? 'high'
  const mode = accountMode(account, session?.permissionMode ?? defaultAccountMode(account, prefs ?? { defaultMode: 'default' }))
  const modes = permissionModesFor(providerOf(account))
  const modeLabel = t(PERMISSION_MODES.find(o => o.value === mode)?.label ?? mode)
  const ModeIcon = mode === 'plan' ? IconPen : mode === 'bypassPermissions' ? IconShieldOff : IconShield

  const modelOptions = useMemo(() => buildModelOptions(account, model, prefs?.defaultModel, t), [account, model, language, prefs?.defaultModel])
  const { accountOptions, resolveAccountPick } = useMemo(
    () => buildAccountPickerData({ accounts, rawProvider, rawAccountId, model, defaultModel: prefs?.defaultModel, hasSession: !!session, busy, google, accountRouting, detailed: false, badgeSize: 15, active: activeAccounts, fullQuota, t }),
    [accounts, rawProvider, rawAccountId, model, prefs?.defaultModel, session, busy, google, accountRouting, activeAccounts, fullQuota, language]
  )
  if (!accounts.length) return null

  const efforts = isCodex || google || apiAccount ? account?.models?.find(m => m.value === model)?.efforts ?? [] : EFFORTS
  const emitChange = (patch: AgentChatModelPatch) => onChange(!session && !patch.accountId && accountId ? { accountId, accountRouting, ...patch } : patch)

  return (
    <div className="agent-chat-pickers" aria-label={t('Réglages de l’agent', 'Agent settings')}>
      <Picker
        className="composer-account"
        value={pickerValueFor(accountRouting, rawProvider, accountId)}
        title={t('Compte', 'Account')}
        valueLabel={account ? (accountRouting === 'auto' ? `${rawProvider === 'antigravity' ? 'Google' : 'Claude'} (auto)` : account.label) : t('Compte', 'Account')}
        width={320}
        align="left"
        direction="up"
        disabled={!!session && busy}
        trigger={
          <span className="trigger-content">
            <Badge account={account} size={15} />
            <span className="composer-picker-label composer-account-label">{account?.label ?? t('Compte', 'Account')}</span>
            {accountRouting === 'auto' && account && <span className="composer-account-auto" aria-hidden="true">Auto</span>}
          </span>
        }
        options={accountOptions}
        onChange={value => { const next = resolveAccountPick(value); if (next) emitChange(next) }}
      />
      <Picker
        className="composer-model"
        value={model}
        title={google ? t('Modèles Gemini', 'Gemini models') : isCodex ? t('Modèles OpenAI', 'OpenAI models') : t('Modèles Claude', 'Claude models')}
        valueLabel={modelLabel(model, account)}
        width={300}
        align="left"
        direction="up"
        trigger={<span className="trigger-content"><span className="composer-picker-label">{modelLabel(model, account)}</span></span>}
        options={modelOptions}
        onChange={value => {
          const opt = account?.models?.find(m => m.value === value)
          emitChange({ model: value, ...(opt?.efforts?.length && !opt.efforts.includes(effort) ? { effort: opt.defaultEffort ?? opt.efforts[0] } : {}) })
        }}
      />
      {efforts.length > 0 && (
        <Picker
          className="composer-effort"
          value={effort}
          title={t('Effort', 'Effort')}
          valueLabel={t(EFFORT_LABELS[effort] ?? effort)}
          width={190}
          align="right"
          direction="up"
          trigger={<span className="trigger-content"><IconGauge className="composer-effort-icon" width={13} height={13} aria-hidden="true" /><span className="composer-picker-label composer-effort-label">{t(EFFORT_LABELS[effort] ?? effort)}</span></span>}
          options={efforts.map(e => ({ value: e, label: t(EFFORT_LABELS[e] ?? e) }))}
          onChange={value => emitChange({ effort: value as Effort })}
        />
      )}
      <Picker
        className="composer-permissions"
        value={mode}
        title={t('Permissions', 'Permissions')}
        valueLabel={modeLabel}
        width={280}
        align="right"
        direction="up"
        trigger={<span className="trigger-content"><ModeIcon className="composer-permissions-icon" width={13} height={13} aria-hidden="true" /><span className="composer-picker-label composer-permissions-label">{modeLabel}</span></span>}
        options={modes.map(m => ({ value: m.value, label: t(m.label), hint: t(m.hint) }))}
        onChange={value => emitChange({ permissionMode: value as PermissionMode })}
      />
    </div>
  )
}
