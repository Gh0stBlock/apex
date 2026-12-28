import { useMemo } from 'react'
import { accountModel } from '../../../shared/accountModels'
import { supportsAutoRouting } from '../../../shared/quota'
import { isApiAccount, providerOf, type AccountRouting, type Effort, type PermissionMode, type SessionSummary } from '../../../shared/types'
import { useI18n } from '../i18n'
import { activeAccountsKey } from '../sessionIndex'
import { useApp } from '../store'
import { EFFORT_LABELS } from '../util'
import { Badge } from './Badge'
import { IconGauge } from './icons'
import { Picker } from './Menu'
import { pickerValueFor, useAgentPickers } from './pickerOptions'

export interface AgentChatModelPatch {
  accountId?: string
  accountRouting?: AccountRouting
  model?: string
  effort?: Effort
  permissionMode?: PermissionMode
}

const NO_SESSIONS: SessionSummary[] = []

export function AgentChatPickers({ session, busy = false, onChange }: { session?: SessionSummary; busy?: boolean; onChange: (patch: AgentChatModelPatch) => void }) {
  const { t } = useI18n()
  const accounts = useApp(s => s.accounts) ?? []
  const prefs = useApp(s => s.prefs)
  const activeKey = useApp(s => activeAccountsKey(s.sessions ?? NO_SESSIONS, s.statuses, session?.id))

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
  const effort = session?.effort ?? prefs?.defaultEffort ?? 'high'
  const { account, accountId, accountOptions, resolveAccountPick, modelPicker, modelPatch, efforts, mode, modes, modeLabel, ModeIcon } = useAgentPickers({
    accounts, prefs, activeKey, rawAccountId, rawAccount, rawProvider, accountRouting, model, effort, permissionMode: session?.permissionMode, hasSession: !!session, busy, detailed: false, badgeSize: 15
  })
  if (!accounts.length) return null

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
      <Picker {...modelPicker} width={300} align="left" direction="up" onChange={value => emitChange(modelPatch(value))} />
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
