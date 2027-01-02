import { useEffect, useState } from 'react'
import { setupAccountReady } from '../../../shared/onboarding'
import { isApiAccount, providerOf, PROVIDER_LABELS, type Account, type Provider } from '../../../shared/types'
import { useI18n } from '../i18n'
import { api } from '../store'
import { AbliterationKeyInput } from './AbliterationKeyEditor'
import { providerLogos } from './Badge'

const SUBSCRIPTIONS: readonly { id: 'claude' | 'codex' | 'antigravity' | 'grok'; label: string; color: string; signIn: readonly [string, string] }[] = [
  { id: 'claude', label: 'Claude', color: '#D97757', signIn: ['Se connecter avec Claude', 'Sign in with Claude'] },
  { id: 'codex', label: 'ChatGPT', color: '#4B9485', signIn: ['Se connecter avec ChatGPT', 'Sign in with ChatGPT'] },
  { id: 'antigravity', label: 'Google · Antigravity', color: '#5D8AA8', signIn: ['Se connecter avec Google', 'Sign in with Google'] },
  { id: 'grok', label: 'xAI · Grok', color: '#4E5D6C', signIn: ['Se connecter avec Grok', 'Sign in with Grok'] }
]
const API_GATEWAYS: readonly [Provider, string][] = [['abliteration', 'Abliteration · API'], ['experiential', 'Experiential · API'], ['grok-api', 'xAI · Grok API']]

export function SetupAccountForm({ busy, act, onConnected, reuse, accounts = [] }: {
  busy: boolean
  act: (fn: () => Promise<unknown>) => Promise<void>
  onConnected: (id: string) => void
  reuse?: (provider: Provider) => string | undefined
  accounts?: Account[]
}) {
  const { t } = useI18n()
  const [provider, setProvider] = useState<Provider>('claude')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [apiKey, setApiKey] = useState('')
  const readyByProvider = (p: Provider) => accounts.filter(a => providerOf(a) === p && setupAccountReady(a)).length
  const readySig = SUBSCRIPTIONS.map(s => `${s.id}:${readyByProvider(s.id)}`).join(',')

  useEffect(() => {
    if (readyByProvider(provider) > 0) {
      const next = SUBSCRIPTIONS.find(s => readyByProvider(s.id) === 0)?.id
      if (next) setProvider(next)
    }
  }, [readySig])

  const apiAccount = isApiAccount({ provider })
  const sub = SUBSCRIPTIONS.find(s => s.id === provider)
  const choose = (value: Provider) => { setProvider(value); setApiKey('') }

  return (
    <form
      className="setup-add"
      onInvalid={e => { (e.target as HTMLElement).closest('details')?.setAttribute('open', '') }}
      onSubmit={e => {
        e.preventDefault()
        if (busy) return
        void act(async () => {
          const existing = apiAccount ? undefined : reuse?.(provider)
          if (existing) { await api.loginAccount(existing); onConnected(existing); return }
          const label = name.trim() || (provider === 'codex' ? 'ChatGPT' : PROVIDER_LABELS[provider])
          const id = await api.addAccount({
            provider,
            label,
            letter: label[0],
            color: sub?.color ?? '#4B9485',
            ...(apiAccount ? { apiKey } : provider === 'antigravity' || provider === 'grok' ? {} : { expectedEmail: email.trim() || undefined })
          })
          onConnected(id)
          setName(''); setEmail(''); setApiKey('')
        })
      }}
    >
      <fieldset disabled={busy}>
        <legend>
          {accounts.some(setupAccountReady)
            ? t('Ajouter un autre compte (Claude, ChatGPT, Google ou Grok)', 'Add another account (Claude, ChatGPT, Google or Grok)')
            : t('Avec quel compte veux-tu commencer ?', 'Which account would you like to use?')}
        </legend>
        <div className="provider-tabs" role="group" aria-label={t('Abonnement', 'Subscription')}>
          {SUBSCRIPTIONS.map(item => {
            const count = readyByProvider(item.id)
            return (
              <button key={item.id} type="button" aria-pressed={provider === item.id} onClick={() => choose(item.id)}>
                <img className="provider-tab-icon" src={providerLogos[item.id]} alt="" aria-hidden="true" />
                {item.label}
                {count > 0 && <span className="setup-provider-count" aria-hidden="true">✓{count > 1 ? ` ${count}` : ''}</span>}
              </button>
            )
          })}
        </div>
        <p className="small muted">
          {t('Utilise ton propre compte. La connexion s’ouvre dans le navigateur ; reviens ici une fois connecté. Apex prépare le composant nécessaire automatiquement. Aucune commande à taper.', 'Use your own account. Sign-in opens in your browser; return here when finished. Apex prepares the required component automatically. No commands to type.')}
        </p>

        <details className="setup-optional" data-testid="custom-api-gateways" open={apiAccount || undefined}>
          <summary>{t('Passerelles API personnalisées', 'Custom API gateways')}</summary>
          <p className="small muted">{t('Pour les clés API facturées à l’usage, séparées de tes abonnements Claude, ChatGPT, Google et Grok.', 'For usage-billed API keys, separate from your Claude, ChatGPT, Google and Grok subscriptions.')}</p>
          <div className="provider-tabs" role="group" aria-label={t('Passerelle API', 'API gateway')}>
            {API_GATEWAYS.map(([id, label]) => (
              <button key={id} type="button" aria-pressed={provider === id} onClick={() => choose(id)}>{label}</button>
            ))}
          </div>
          {apiAccount && <AbliterationKeyInput provider={provider === 'experiential' ? 'experiential' : provider === 'grok-api' ? 'grok-api' : 'abliteration'} value={apiKey} onChange={setApiKey} disabled={busy} />}
        </details>

        <details className="setup-optional">
          <summary>{t('Options du compte', 'Account options')}</summary>
          <label>
            {t('Nom du compte (facultatif)', 'Account name (optional)')}
            <input className="field" value={name} onChange={e => setName(e.target.value)} maxLength={120} placeholder={t('Perso, travail…', 'Personal, work…')} />
          </label>
          {!apiAccount && provider !== 'antigravity' && provider !== 'grok' && (
            <label>
              {t('Adresse email attendue (facultative)', 'Expected email (optional)')}
              <input className="field" type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com" />
            </label>
          )}
        </details>

        <button type="submit" className="btn primary" disabled={busy || (apiAccount && !apiKey.trim())}>
          {busy ? t('Préparation…', 'Preparing…') : apiAccount ? t('Connecter la clé API', 'Connect API key') : t(...(sub ?? SUBSCRIPTIONS[0]).signIn)}
        </button>
        <p className="small muted">{t('Au premier lancement, le téléchargement peut prendre quelques minutes. Une connexion internet est nécessaire.', 'On first use, downloading can take a few minutes. An internet connection is required.')}</p>
      </fieldset>
    </form>
  )
}
