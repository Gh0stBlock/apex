import type {Account} from '../../../shared/types'
import {EXPERIENTIAL_CONSOLE} from '../../../shared/experiential'
import {api} from '../store'
import {useI18n} from '../i18n'
import {relative} from '../util'

export function ExperientialBalanceSummary({account}:{account:Account}) {
  const {t,language}=useI18n(),money=new Intl.NumberFormat(language==='en'?'en-US':'fr-FR',{style:'currency',currency:'USD'}),limit=account.apiKeyLimits
  const balance=account.apiBalance?money.format(account.apiBalance.availableUsd):t('Indisponible','Unavailable')
  const daily=typeof limit?.dailyRemainingUsd==='number'?`${money.format(limit.dailyRemainingUsd)}${t(' /jour',' /day')}`:limit?.dailyLimitUsd===null?t('Sans plafond journalier','No daily cap'):t('Limite non disponible','Limit unavailable')
  return <span className="api-billing-compact" title={t(`Solde de crédits API : ${balance}. Clé : ${daily}. Les quotas promotionnels gratuits sont séparés.`,`API credit balance: ${balance}. Key: ${daily}. Free promotional allowances are separate.`)}><span aria-label={`${t('Solde de crédits (API)','Credit balance (API)')}: ${balance}`}>{balance}</span><small>{daily}</small></span>
}
export function ExperientialBilling({account}:{account:Account}) {
  const {t,language}=useI18n(),money=new Intl.NumberFormat(language==='en'?'en-US':'fr-FR',{style:'currency',currency:'USD'}),limits=account.apiKeyLimits,balance=account.apiBalance
  const daily=typeof limits?.dailyRemainingUsd==='number'?money.format(limits.dailyRemainingUsd):limits?.dailyLimitUsd===null?t('Sans plafond journalier','No daily cap'):t('Non disponible','Unavailable')
  const number=new Intl.NumberFormat(language==='en'?'en-US':'fr-FR')
  return <div className="usage account-usage api-billing">
    <dl className="api-billing-metrics"><div><dt>{t('Solde de crédits (API)','Credit balance (API)')}</dt><dd>{balance?money.format(balance.availableUsd):t('Non disponible','Unavailable')}</dd></div><div><dt>{t('Restant dans la limite journalière','Daily key remaining')}</dt><dd>{daily}</dd>{typeof limits?.dailyLimitUsd==='number' && <small>{t('Plafond','Cap')} : {money.format(limits.dailyLimitUsd)}</small>}</div></dl>
    {(limits?.requestsPerMinute!==undefined || limits?.tokensPerMinute!==undefined) && <small className="muted">{limits.requestsPerMinute!==undefined?`${limits.requestsPerMinute===null?t('Requêtes sans plafond','Uncapped requests'):number.format(limits.requestsPerMinute)+' req/min'}`:''}{limits.tokensPerMinute!==undefined?` · ${limits.tokensPerMinute===null?t('Tokens sans plafond','Uncapped tokens'):number.format(limits.tokensPerMinute)+' tokens/min'}`:''}</small>}
    {typeof limits?.dailyLimitUsd==='number' && <small className="muted">{t('Limite de la clé remise à zéro à 00:00 UTC.','Key daily limit resets at 00:00 UTC.')}</small>}
    <small className="muted">{t('Les crédits du compte et les quotas des modèles gratuits sont distincts. Les choix « Free only » s’arrêtent à la limite gratuite.','Account credits and free-model allowances are separate. “Free only” choices stop at the free limit.')}</small>
    {balance && <small className="muted">{t('Consommation cumulée du compte (API)','Account lifetime usage (API)')} : {money.format(balance.usageUsd)} · {relative(balance.updatedAt)}</small>}
    <button type="button" className="btn small" onClick={()=>void api.openExternal(EXPERIENTIAL_CONSOLE)}>{t('Crédits et limites Experiential','Experiential credits and limits')} ↗</button>
  </div>
}
