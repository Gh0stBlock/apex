// Offers a one-click reconnect in the conversation when Claude refuses its account's sign-in
// (Claude Code caps how long a browser login lasts), instead of leaving only the raw CLI error.
import { useEffect, useState } from 'react'
import { isSignInError } from '../../../shared/authErrors'
import { isApiAccount, providerOf, type Account, type Item } from '../../../shared/types'
import { useI18n } from '../i18n'
import { isLimited } from '../util'
import { api, continueOn, toast } from '../store'
import { Badge } from './Badge'
import { AccountLoginHelp } from './SetupExtras'
import { errorText } from './ui'

/** Id of the latest sign-in error when it is the conversation's last event, else undefined. */
export function signInFailure(items: readonly Item[] | undefined): string | undefined {
  const last = items?.findLast(item => item.kind !== 'usage' && item.kind !== 'plan')
  return last?.kind === 'notice' && last.tone === 'error' && !last.fromConversation && isSignInError(last.text) ? last.id : undefined
}

export function SignInBanner({ sessionId, account, accounts, items, working }: {
  sessionId: string
  account: Account | undefined
  accounts: readonly Account[]
  items: readonly Item[] | undefined
  working: boolean
}) {
  const { t } = useI18n()
  // Key of the failure a reconnect was started for: loginAccount resolves once the browser opens, not when sign-in ends.
  const [started, setStarted] = useState<string>()
  const failure = signInFailure(items)
  const claude = !!account && !isApiAccount(account) && providerOf(account) === 'claude'
  // A previously connected account that is now signed out needs the same reconnect, even before a send fails.
  const key = !claude ? undefined : failure ?? (account.loggedIn || !account.email ? undefined : `signed-out:${account.id}`)
  const done = !!key && started === key && !!account?.loggedIn && !account.loginPending
  useEffect(() => { if (done) toast(t('Compte reconnecté. Renvoie ton message.', 'Account reconnected. Send your message again.'), 'info') }, [done])
  if (!account || !key || working || done) return null
  const others = accounts.filter(a => a.id !== account.id && providerOf(a) === 'claude' && !isApiAccount(a) && a.loggedIn && !isLimited(a)).slice(0, 3)
  // Marked once the browser is open: by then the account already reports its pending sign-in.
  const reconnect = () => void api.loginAccount(account.id).then(() => setStarted(key)).catch(error => toast(errorText(error)))
  return (
    <div className="banner limit sign-in-banner" role="alert">
      <div className="banner-text">
        <strong>{account.letter} · {account.label} · {t('connexion Claude expirée', 'Claude sign-in expired')}</strong>
        <div className="muted small">{t('Claude limite la durée d’une connexion. Reconnecte ce compte dans le navigateur, puis renvoie ton message.', 'Claude caps how long a sign-in lasts. Reconnect this account in the browser, then send your message again.')}</div>
        <AccountLoginHelp account={account} />
      </div>
      <div className="banner-actions">
        <button type="button" className="btn primary" disabled={account.loginPending} onClick={reconnect}>
          {account.loginPending ? t('Connexion en cours…', 'Signing in…') : t('Se reconnecter', 'Reconnect')}
        </button>
        {others.map(a => <button type="button" key={a.id} className="btn" onClick={() => void continueOn(sessionId, a.id)}><Badge account={a} size={15} /> {t('Passer sur', 'Switch to')} {a.label}</button>)}
      </div>
    </div>
  )
}
