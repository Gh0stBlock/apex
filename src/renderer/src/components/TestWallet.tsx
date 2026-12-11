import { useState } from 'react'
import { api, toast, useApp } from '../store'
import { useI18n } from '../i18n'

export function TestWallet() {
  const { t } = useI18n()
  const wallet = useApp((state) => state.testWallet)
  const error = useApp((state) => state.testWalletError)
  const [copied, setCopied] = useState(false)
  if (!wallet) return error ? <div className="test-wallet-error" title={error}>{t('Wallet indisponible', 'Wallet unavailable')}</div> : null
  return <div className="test-wallet" aria-label={t('Wallet de test', 'Test wallet')}>
    <button type="button" className="test-wallet-portfolio" data-jarvis="never" title={`${wallet.address}\nDeBank`}
      onClick={() => void api.openTestWalletPortfolio().catch((e) => toast(e.message))}>
      <span className="test-wallet-label">{t('Wallet de test', 'Test wallet')} ↗</span>
      <code>{wallet.address.slice(0, 8)}…{wallet.address.slice(-6)}</code>
    </button>
    <button type="button" className="test-wallet-copy" data-jarvis="never" aria-label={t('Copier l’adresse du wallet', 'Copy wallet address')}
      onClick={() => void api.copyTestWalletAddress().then(() => setCopied(true)).catch((e) => toast(e.message))}
      onBlur={() => setCopied(false)}>{copied ? '✓' : t('Copier', 'Copy')}</button>
  </div>
}
