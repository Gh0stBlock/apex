import { providerOf, PROVIDER_NAMES, type Account, type Provider } from '../../../shared/types'

export const providerLogos: Record<Provider, string> = {
  claude: new URL('../assets/providers/claude.svg', import.meta.url).href,
  codex: new URL('../assets/providers/openai.svg', import.meta.url).href,
  antigravity: new URL('../assets/providers/google.svg', import.meta.url).href,
  grok: new URL('../assets/providers/grok.svg', import.meta.url).href,
  'grok-api': new URL('../assets/providers/grok.svg', import.meta.url).href,
  abliteration: new URL('../assets/providers/abliteration.svg', import.meta.url).href,
  experiential: new URL('../assets/providers/experiential.svg', import.meta.url).href
}

/** The provider logo on the account's chosen color. */
export function Badge({ account, size = 18, dim }: { account: Account | undefined; size?: number; dim?: boolean }) {
  const color = account?.color ?? '#8a877f'
  const provider = providerOf(account)
  const logoSize = Math.round(size * (size <= 18 ? 0.8 : 0.7))
  return (
    <span
      className={`badge ${provider}${dim ? ' dim' : ''}`}
      title={account ? `${PROVIDER_NAMES[provider]} · ${account.label}${account.email ? ' · ' + account.email : ''}` : 'Compte inconnu'}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.58), background: color }}
    >
      {account ? <img src={providerLogos[provider]} alt={PROVIDER_NAMES[provider]} width={logoSize} height={logoSize} draggable={false} /> : '?'}
    </span>
  )
}

export function UsageBar({ value, limited }: { value: number | undefined; limited?: boolean }) {
  const v = Math.max(0, Math.min(1, value ?? 0))
  const tone = limited || v >= 1 ? 'full' : v >= 0.85 ? 'high' : 'ok'
  return (
    <span className="usage-bar">
      <span className={`usage-fill ${tone}`} style={{ width: `${v * 100}%` }} />
    </span>
  )
}
