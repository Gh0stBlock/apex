import { useMemo } from 'react'
import { accountMode, accountModel, defaultAccountMode, permissionModesFor } from '../../../shared/accountModels'
import { isGrokProvider } from '../../../shared/grok'
import { primaryAccountUsage } from '../../../shared/accountUsage'
import { accountReserveState, isFullQuotaActive, parseActiveAccountCounts, providerReserveStatus, routeProviderAccount, supportsAutoRouting, type AutoRoutedProvider } from '../../../shared/quota'
import { currentUtilization, DEFAULT_MODEL, EFFORTS, FALLBACK_MODELS, isApiAccount, PERMISSION_MODES, PROVIDER_NAMES, providerOf, type Account, type AccountRouting, type Effort, type PermissionMode, type Prefs, type Provider } from '../../../shared/types'
import { useI18n } from '../i18n'
import { clockTime, isLimited, limitResetsAt, modelLabel, modelOptionLabel, percent, prettyModel, previousModelValues } from '../util'
import { Badge } from './Badge'
import { IconPen, IconShield, IconShieldOff } from './icons'
import type { MenuOption } from './Menu'

type Translate = (fr: string, en?: string) => string

export function buildModelOptions(
  account: Account | undefined,
  model: string,
  defaultModel: string | undefined,
  t: Translate,
  currentHint?: string
): MenuOption<string>[] {
  const nativeClaude = providerOf(account) === 'claude'
  const list = account?.models?.length ? account.models : nativeClaude ? FALLBACK_MODELS : []
  const preferred = defaultModel || DEFAULT_MODEL
  // An alias resolving to exactly the saved default ("opus" -> Opus 5.5) would only repeat that entry.
  const repeat = nativeClaude
    ? list.find(m => m.value !== 'default' && m.value !== model && !/^claude-/i.test(m.value) && m.resolvedModel?.replace(/\[1m\]$/i, '') === preferred)?.value
    : undefined
  const previous = nativeClaude ? previousModelValues(list) : new Set<string>()
  const entries: MenuOption<string>[] = list.filter(m => m.value !== repeat).map(m => ({
    value: m.value,
    label: modelOptionLabel(m, nativeClaude),
    hint: m.description,
    ...(previous.has(m.value) ? { section: t('Versions précédentes', 'Previous versions') } : {})
  }))
  const opts = [...entries.filter(o => !o.section), ...entries.filter(o => o.section)]
  if (nativeClaude && preferred !== 'default' && !opts.some(o => o.value === preferred)) {
    opts.unshift({ value: preferred, label: prettyModel(preferred), hint: t('Défaut d’Apex', 'Apex default') })
  }
  if (model && nativeClaude && !opts.some(o => o.value === model)) {
    opts.unshift({ value: model, label: modelLabel(model, account), ...(currentHint ? { hint: currentHint } : {}) })
  }
  return opts
}

export function buildAccountPickerData({
  accounts, rawProvider, rawAccountId, model, defaultModel, hasSession, busy, google, accountRouting, detailed, badgeSize, active, fullQuota = false, t
}: {
  accounts: Account[]
  rawProvider: Provider
  rawAccountId: string | null
  model: string
  defaultModel: string | undefined
  hasSession: boolean
  busy: boolean
  google: boolean
  accountRouting: AccountRouting
  detailed: boolean
  badgeSize: number
  active?: ReadonlyMap<string, number>
  fullQuota?: boolean
  t: Translate
}) {
  const labelCounts = new Map<string, number>()
  for (const a of accounts) labelCounts.set(a.label, (labelCounts.get(a.label) ?? 0) + 1)
  const accountDisplayName = (a: Account): string => (labelCounts.get(a.label) ?? 0) > 1 && a.email ? `${a.label} (${a.email})` : a.label
  const windowLabel = (label: string): string => (label === '5h' ? t('5 heures') : label === '7d' ? t('7 jours') : t(label))

  const quotaSnippet = (a: Account, targetModel: string): string => {
    if (!a.loggedIn) return t('non connecté')
    if (isApiAccount(a)) return t('Clé API vérifiée · usage sur crédits', 'Verified API key · credit-based usage')
    const state = accountReserveState(a, targetModel)
    if (state.quota.status === 'blocked') {
      const resets = state.quota.blockedUntil ? Math.round(Date.parse(state.quota.blockedUntil) / 1000) : limitResetsAt(a)
      return `${t('à sa limite')}${resets ? `, ${t('reprise', 'resets')} ${clockTime(resets)}` : ''}`
    }
    if (state.reserveWindow) return `${windowLabel(state.reserveWindow.label)} : ${Math.round(state.reserveWindow.usedPercent)} % · ${t('réserve', 'reserve')}`
    if (state.primaryWindow && state.primaryWindow.usedPercent !== null) {
      const resets = state.primaryWindow.resetsAt ? Math.round(Date.parse(state.primaryWindow.resetsAt) / 1000) : undefined
      return `${windowLabel(state.primaryWindow.label)} : ${Math.round(state.primaryWindow.usedPercent)} %${resets ? ` · ${t('reprise', 'resets')} ${clockTime(resets)}` : ''}`
    }
    const w = primaryAccountUsage(a), u = currentUtilization(w)
    return w && u !== undefined ? `${t(w.label)} : ${percent(u)}` : ''
  }

  const providerModelFor = (provider: AutoRoutedProvider, list: Account[]): string => {
    if (provider === rawProvider) return model
    if (provider === 'claude') return defaultModel || DEFAULT_MODEL
    return accountModel(list.find(a => a.loggedIn) ?? list[0], defaultModel)
  }

  const directAccountOption = (a: Account, section?: string): MenuOption<string> => {
    const limited = isLimited(a), w = primaryAccountUsage(a), u = currentUtilization(w), resets = limitResetsAt(a)
    const disabled = !a.loggedIn || (hasSession && busy && (detailed ? (google ? a.id === rawAccountId : a.provider !== 'antigravity') : true))
    const hint = detailed && hasSession && busy && !google && a.provider === 'antigravity' && a.loggedIn
      ? t('Arrête la réponse en cours et continue ce fil avec Google', 'Stop the current response and continue this conversation with Google')
      : detailed && hasSession && busy && google && a.id !== rawAccountId && a.loggedIn
        ? t('Arrête la réponse Google et continue ce fil avec ce compte', 'Stop the Google response and continue this conversation with this account')
        : !a.loggedIn
          ? t('non connecté', 'signed out')
          : limited
            ? `${t('à sa limite', 'at limit')}${resets ? `, ${t('reprise', 'resets')} ${clockTime(resets)}` : ''}`
            : isApiAccount(a)
              ? (detailed ? t('Clé API vérifiée · usage sur crédits', 'Verified API key · credit-based usage') : t('Clé API · usage à la carte', 'API key · credit-based'))
              : `${a.email ?? ''}${w && u !== undefined ? `${a.email ? ' · ' : ''}${t(w.label)} : ${percent(u)}` : ''}`
    return {
      value: a.id,
      ...(section ? { section } : {}),
      disabled,
      label: (
        <span className="account-option">
          <Badge account={a} size={badgeSize} dim={!a.loggedIn} />
          <span>{a.label}<span className="account-provider">{PROVIDER_NAMES[providerOf(a)]}</span></span>
        </span>
      ),
      hint
    }
  }

  const providerGroupOption = (provider: AutoRoutedProvider, title: string, list: Account[]): MenuOption<string> => {
    const targetModel = providerModelFor(provider, list)
    const preferredId = provider === rawProvider ? rawAccountId : null
    const stayOnPreferred = hasSession && provider === rawProvider
    const route = routeProviderAccount(accounts, provider, targetModel, { preferredId, includeBlocked: true, active, stayOnPreferred, fullQuota })
    const hasLoggedIn = list.some(a => a.loggedIn && !a.loginPending)
    const chosen = route?.account ?? list.find(a => a.loggedIn) ?? list[0]
    const autoValue = provider === 'claude' ? 'auto:claude' : 'auto:antigravity'

    if (!detailed) {
      return {
        value: autoValue,
        disabled: !hasLoggedIn || (hasSession && busy),
        expandLabel: provider === 'claude' ? t('Choisir un compte Claude', 'Choose a Claude account') : t('Choisir un compte Google', 'Choose a Google account'),
        label: <span className="account-option"><Badge account={chosen} size={badgeSize} dim={!hasLoggedIn} /><span>{title}<span className="account-provider">{t('Auto', 'Auto')}</span></span></span>,
        hint: route ? `${t('Retenu', 'Selected')} : ${route.account.label}` : '',
        children: list.map(a => directAccountOption(a))
      }
    }

    const reserveStatus = providerReserveStatus(accounts, provider, targetModel, { preferredId, active, stayOnPreferred, fullQuota })
    const disabled = !hasLoggedIn || (hasSession && busy && !google && provider !== 'antigravity' && provider !== rawProvider)
    const snippet = route ? quotaSnippet(route.account, targetModel) : ''
    const nextReset = reserveStatus.nextResetAtMs ? ` · ${t('reprise auto', 'auto-resumes')} ${clockTime(Math.round(reserveStatus.nextResetAtMs / 1000))}` : ''
    const hint = hasSession && busy && !google && provider === 'antigravity' && hasLoggedIn
      ? t('Arrête la réponse en cours et continue ce fil avec Google', 'Stop the current response and continue this conversation with Google')
      : hasSession && busy && google && provider !== 'antigravity' && hasLoggedIn
        ? t('Arrête la réponse Google et continue ce fil avec Claude', 'Stop the Google response and continue this conversation with Claude')
        : !hasLoggedIn
          ? t('non connecté')
          : route?.tier === 'blocked'
            ? `${t('Tous les comptes à leur limite', 'All accounts at their limit')}${nextReset || (route.quota.blockedUntil ? `, ${t('reprise', 'resets')} ${clockTime(Math.round(Date.parse(route.quota.blockedUntil) / 1000))}` : '')}`
            : reserveStatus.allConstrained
              ? `${fullQuota ? t('Tous les quotas inclus à 100 %', 'All included quotas at 100%') : t('Pause réserve (90 % / 95 %)', 'Reserve pause (90% / 95%)')}${nextReset}`
              : route
                ? `${t('Retenu', 'Selected')} : ${accountDisplayName(route.account)}${snippet ? ` · ${snippet}` : ''}`
                : ''
    return {
      value: autoValue,
      disabled,
      expandLabel: provider === 'claude' ? t('Choisir un compte Claude', 'Choose a Claude account') : t('Choisir un compte Google', 'Choose a Google account'),
      label: <span className="account-option"><Badge account={chosen} size={badgeSize} dim={!hasLoggedIn} /><span>{title}<span className="account-provider">{t('Auto', 'Auto')}</span></span></span>,
      hint,
      children: list.map((a): MenuOption<string> => {
        const isCurrent = a.id === rawAccountId
        const childDisabled = !a.loggedIn || (hasSession && busy && (google ? (isCurrent && accountRouting === 'manual') : provider === 'antigravity' ? false : !(isCurrent && accountRouting === 'auto')))
        const childHint = hasSession && busy && !google && provider === 'antigravity' && a.loggedIn
          ? t('Arrête la réponse en cours et continue ce fil avec Google', 'Stop the current response and continue this conversation with Google')
          : hasSession && busy && google && !isCurrent && a.loggedIn
            ? t('Arrête la réponse Google et continue ce fil avec ce compte', 'Stop the Google response and continue this conversation with this account')
            : !a.loggedIn
              ? t('non connecté')
              : [a.email, quotaSnippet(a, targetModel)].filter(Boolean).join(' · ')
        return {
          value: a.id,
          disabled: childDisabled,
          label: (
            <span className="account-option">
              <Badge account={a} size={badgeSize} dim={!a.loggedIn} />
              <span>{a.label}{route?.account.id === a.id && route.tier !== 'blocked' ? <span className="account-provider">{t('auto', 'auto')}</span> : null}</span>
            </span>
          ),
          hint: childHint
        }
      })
    }
  }

  const claudeAccounts = accounts.filter(a => providerOf(a) === 'claude')
  const codexAccounts = accounts.filter(a => providerOf(a) === 'codex')
  const googleAccounts = accounts.filter(a => providerOf(a) === 'antigravity')
  const grokAccounts = accounts.filter(a => providerOf(a) === 'grok')
  const apiAccounts = accounts.filter(a => isApiAccount(a))
  const accountOptions: MenuOption<string>[] = [
    ...(claudeAccounts.length ? [providerGroupOption('claude', 'Claude', claudeAccounts)] : []),
    ...codexAccounts.map(a => directAccountOption(a)),
    ...(googleAccounts.length ? [providerGroupOption('antigravity', 'Google', googleAccounts)] : []),
    ...grokAccounts.map(a => directAccountOption(a)),
    ...apiAccounts.map(a => directAccountOption(a, t('Comptes API', 'API accounts')))
  ]
  const anyAccountEnabled = accountOptions.some(o => !o.disabled || o.children?.some(c => !c.disabled))
  const resolveAccountPick = (value: string): { accountId: string; accountRouting: AccountRouting } | null => {
    if (value === 'auto:claude' || value === 'auto:antigravity') {
      const provider: AutoRoutedProvider = value === 'auto:claude' ? 'claude' : 'antigravity'
      const targetModel = providerModelFor(provider, provider === 'claude' ? claudeAccounts : googleAccounts)
      const stayOnPreferred = hasSession && provider === rawProvider
      const routed = routeProviderAccount(accounts, provider, targetModel, { preferredId: provider === rawProvider ? rawAccountId : null, includeBlocked: true, active, stayOnPreferred, fullQuota })
      return routed ? { accountId: routed.account.id, accountRouting: 'auto' } : null
    }
    return { accountId: value, accountRouting: 'manual' }
  }
  return { accountDisplayName, accountOptions, anyAccountEnabled, resolveAccountPick }
}

export function pickerValueFor(accountRouting: AccountRouting, rawProvider: Provider, accountId: string | null): string {
  return accountRouting === 'auto' && supportsAutoRouting(rawProvider)
    ? (rawProvider === 'claude' ? 'auto:claude' : 'auto:antigravity')
    : (accountId ?? '')
}

export function resolveDisplayAccount(
  accounts: readonly Account[],
  summary: { accountId: string | null; provider?: Provider; accountRouting?: AccountRouting; model?: string } | undefined,
  busy: boolean,
  active?: ReadonlyMap<string, number>,
  fullQuota = false
): Account | undefined {
  if (!summary) return undefined
  const raw = accounts.find(a => a.id === summary.accountId)
  const provider = summary.provider ?? providerOf(raw)
  if (summary.accountRouting === 'auto' && !busy && supportsAutoRouting(provider)) {
    return routeProviderAccount([...accounts], provider, summary.model ?? 'default', { preferredId: summary.accountId, includeBlocked: true, active, stayOnPreferred: true, fullQuota })?.account ?? raw
  }
  return raw
}

/**
 * What the account, model, effort and permission pickers show, for a conversation or for a new one: the composer and Agent Chat
 * offer the same choices. `held`: the account cannot change for now, so the one at work is shown, not the one Auto would take.
 */
export function useAgentPickers({ accounts, prefs, activeKey, rawAccountId, rawAccount, rawProvider, accountRouting, model, effort, permissionMode, hasSession, busy, held = busy, detailed, badgeSize, currentHint }: {
  accounts: Account[]
  prefs: Prefs | undefined
  activeKey: string
  rawAccountId: string | null
  rawAccount: Account | undefined
  rawProvider: Provider
  accountRouting: AccountRouting
  model: string
  effort: Effort
  permissionMode: PermissionMode | undefined
  hasSession: boolean
  busy: boolean
  held?: boolean
  detailed: boolean
  badgeSize: number
  currentHint?: string
}) {
  const { t, language } = useI18n()
  const active = useMemo(() => parseActiveAccountCounts(activeKey), [activeKey])
  const fullQuota = isFullQuotaActive(prefs)
  const route = accountRouting === 'auto' && supportsAutoRouting(rawProvider)
    ? routeProviderAccount(accounts, rawProvider, model, { preferredId: rawAccountId, includeBlocked: true, active, stayOnPreferred: hasSession, fullQuota })
    : undefined
  const account = accountRouting === 'auto' && (!hasSession || !held) ? route?.account ?? rawAccount : rawAccount
  const google = rawProvider === 'antigravity', isCodex = providerOf(account) === 'codex', isGrok = isGrokProvider(providerOf(account)), apiAccount = isApiAccount(account)
  const mode = accountMode(account, permissionMode ?? defaultAccountMode(account, prefs ?? { defaultMode: 'default' }))
  const modelOptions = useMemo(() => buildModelOptions(account, model, prefs?.defaultModel, t, currentHint), [account, model, language, prefs?.defaultModel])
  const accountPicker = useMemo(
    () => buildAccountPickerData({ accounts, rawProvider, rawAccountId, model, defaultModel: prefs?.defaultModel, hasSession, busy, google, accountRouting, detailed, badgeSize, active, fullQuota, t }),
    [accounts, rawProvider, rawAccountId, model, prefs?.defaultModel, hasSession, busy, google, accountRouting, active, fullQuota, language]
  )
  return {
    ...accountPicker, route, account, accountId: account?.id ?? rawAccountId, google,
    efforts: isCodex || google || isGrok || apiAccount ? account?.models?.find(m => m.value === model)?.efforts ?? [] : EFFORTS,
    mode, modes: permissionModesFor(providerOf(account)), modeLabel: t(PERMISSION_MODES.find(o => o.value === mode)?.label ?? mode),
    ModeIcon: mode === 'plan' ? IconPen : mode === 'bypassPermissions' ? IconShieldOff : IconShield,
    modelPicker: {
      className: 'composer-model', value: model, options: modelOptions, valueLabel: modelLabel(model, account),
      title: google ? t('Modèles Gemini', 'Gemini models') : isGrok ? t('Modèles Grok', 'Grok models') : account?.provider === 'experiential' ? t('Modèles Experiential', 'Experiential models') : apiAccount ? t('Modèles Abliteration', 'Abliteration models') : isCodex ? t('Modèles OpenAI', 'OpenAI models') : t('Modèles Claude', 'Claude models'),
      trigger: <span className="trigger-content"><span className="composer-picker-label">{modelLabel(model, account)}</span></span>
    },
    /** A model that does not take the current effort comes with its own. */
    modelPatch: (value: string): { model: string; effort?: Effort } => {
      const option = account?.models?.find(m => m.value === value)
      return { model: value, ...(option?.efforts?.length && !option.efforts.includes(effort) ? { effort: option.defaultEffort ?? option.efforts[0] } : {}) }
    }
  }
}
