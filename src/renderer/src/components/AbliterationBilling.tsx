import type {Account} from '../../../shared/types'
import {spendingWeek} from '../../../shared/apiSpending'
import {api} from '../store'
import {useI18n} from '../i18n'
import {relative} from '../util'
import {ABLITERATION_CONSOLE} from '../../../shared/abliteration'
import {GROK_CONSOLE} from '../../../shared/grok'

export function AbliterationBalanceSummary({account}:{account:Account}) {
  const {t,language}=useI18n(),money=new Intl.NumberFormat(language==='en'?'en-US':'fr-FR',{style:'currency',currency:'USD'})
  const grokApi=account.provider==='grok-api'
  const spend=account.apiSpending,week=spendingWeek(),current=spend?.weekStart===week?spend:undefined
  const balance=account.apiBalance?money.format(account.apiBalance.availableUsd):t('Indisponible','Unavailable')
  const weekly=spend?`≈ ${money.format(current?.amountUsd ?? 0)}`:t('Indisponible','Unavailable')
  if(grokApi) {
    return <span className="api-billing-compact" title={t(`Clé API xAI. Semaine du ${week} : ${weekly}, estimation Apex uniquement.`,`xAI API key. Week of ${week}: ${weekly}, Apex estimate only.`)}>
      <span>API</span>
      <small aria-label={`${t('Dépense cette semaine, estimation Apex','Spending this week, Apex estimate')}: ${weekly}`}>{weekly}{t(' /sem.',' /wk')}{current?.partial?' *':''}</small>
    </span>
  }
  return <span className="api-billing-compact" title={t(`Solde API : ${balance}. Semaine du ${week} : ${weekly}, estimation Apex uniquement.`,`API balance: ${balance}. Week of ${week}: ${weekly}, Apex estimate only.`)}>
    <span aria-label={`${t('Solde de crédits (API)','Credit balance (API)')}: ${balance}`}>{balance}</span>
    <small title={current?.partial?t('Estimation partielle : certains compteurs, dates ou tarifs sont manquants.','Partial estimate: some usage counters, dates or prices are missing.'):undefined} aria-label={`${t('Dépense cette semaine, estimation Apex','Spending this week, Apex estimate')}: ${weekly}${current?.partial?t(', partielle',', partial'):''}`}>{weekly}{t(' /sem.',' /wk')}{current?.partial?' *':''}</small>
  </span>
}

export function AbliterationBilling({account,now}:{account:Account;now:number}) {
  const {t,language}=useI18n(),money=new Intl.NumberFormat(language==='en'?'en-US':'fr-FR',{style:'currency',currency:'USD'})
  const grokApi=account.provider==='grok-api'
  const balance=account.apiBalance,spend=account.apiSpending,week=spendingWeek(now),current=spend?.weekStart===week?spend:undefined
  const consoleUrl=grokApi?GROK_CONSOLE:ABLITERATION_CONSOLE
  return <div className="usage account-usage api-billing">
    <dl className="api-billing-metrics">
      {!grokApi && <div><dt>{t('Solde de crédits (API)','Credit balance (API)')}</dt><dd>{balance?money.format(balance.availableUsd):t('Non disponible','Unavailable')}</dd></div>}
      <div><dt>{t('Dépense cette semaine','Spending this week')}</dt><dd>{spend?`≈ ${money.format(current?.amountUsd ?? 0)}`:t('Non disponible','Unavailable')}</dd><small>{t('Apex · estimation','Apex · estimate')}</small></div>
    </dl>
    <small className="muted" title={t('Semaine du lundi au dimanche, heure du Mac. Tarifs publics appliqués aux tokens rapportés à Apex, hors outils, taxes et remises. Ce n’est pas le total facturé du compte.','Monday to Sunday in the Mac time zone. Published rates applied to tokens reported to Apex, excluding tools, taxes and discounts. This is not the provider account invoice total.')}>
      {t('Semaine du','Week of')} {week}{balance?` · ${relative(balance.updatedAt)}`:''}
    </small>
    {(current?.partial || (current?.unpricedTokens ?? 0)>0) && <small className="muted">{t('Estimation partielle : certains compteurs, dates ou tarifs sont manquants.','Partial estimate: some usage counters, dates or tarifs are missing.')}</small>}
    {balance && <small className="muted">{balance.totalCreditsUsd!==undefined?`${t('Total crédité (API)','Total credited (API)')} : ${money.format(balance.totalCreditsUsd)} · `:''}{t('Consommation cumulée du compte (API)','Account lifetime usage (API)')} : {money.format(balance.usageUsd)}</small>}
    <button type="button" className="btn small" onClick={()=>void api.openExternal(consoleUrl)}>{grokApi?t('Ouvrir console.x.ai','Open console.x.ai'):t('Ouvrir la console','Open console')} ↗</button>
  </div>
}
