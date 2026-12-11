import {useState} from 'react'
import type {Account,ResetCredit} from '../../../shared/types'
import {usableResetCredits} from '../../../shared/resetCredits'
import {accountUsageWindows} from '../../../shared/accountUsage'
import {api,toast,useApp} from '../store'
import {useI18n} from '../i18n'
import {percent,relative} from '../util'
import {IconGift} from './icons'

type T=ReturnType<typeof useI18n>['t']
const SOON_MS=3*86400000

function expiryText(credit:ResetCredit|undefined,t:T,language:string):string {
  // ChatGPT may report only a count: then the date is unknown, not absent.
  if(!credit)return t('date d’expiration inconnue','expiry date unknown')
  if(!credit.expiresAt)return t('sans date d’expiration','no expiry date')
  const date=new Date(credit.expiresAt*1000),locale=language==='en'?'en-GB':'fr-FR',left=Math.max(0,credit.expiresAt*1000-Date.now())
  const when=`${date.toLocaleDateString(locale,{day:'numeric',month:'short'})} ${date.toLocaleTimeString(locale,{hour:'2-digit',minute:'2-digit'})}`
  const hours=Math.floor(left/3600000),days=Math.round(left/86400000)
  const remaining=left>=86400000?t(`dans ${days} j`,`in ${days} d`):hours?t(`dans ${hours} h`,`in ${hours} h`):t('dans moins d’1 h','in under 1 h')
  return t(`expire le ${when} (${remaining})`,`expires ${when} (${remaining})`)
}

function giftTitle(count:number,soonest:ResetCredit|undefined,t:T,language:string):string {
  const head=count===1?t('1 reset de limites offert','1 free limit reset'):t(`${count} resets de limites offerts`,`${count} free limit resets`)
  return `${head} · ${count>1 && soonest?t('le prochain ','next ')+expiryText(soonest,t,language):expiryText(soonest,t,language)}`
}

const expiresSoon=(credit:ResetCredit|undefined)=>!!credit?.expiresAt && credit.expiresAt*1000-Date.now()<SOON_MS

/** Claude tells only whether some are left; they are spent in Claude itself. */
function claudeTitle(account:Account,t:T,language:string):string {
  const credit=usableResetCredits(account).credits[0],checked=account.resetCredits?.updatedAt
  return [t('Resets de limite Claude disponibles','Claude limit resets available'),
    ...(credit?.expiresAt?[t('le dernier ','the last one ')+expiryText(credit,t,language)]:[]),
    t('à utiliser sur claude.ai (Réglages › Usage) ou avec /limit-reset dans Claude Code','use them on claude.ai (Settings › Usage) or with /limit-reset in Claude Code'),
    ...(checked?[t(`vérifié par Claude ${relative(checked)}`,`checked by Claude ${relative(checked)}`)]:[])].join(' · ')
}

/** The small gift on an account row: present only while a reset can be used. */
export function ResetGift({account}:{account:Account}) {
  const {t,language}=useI18n(),{count,credits}=usableResetCredits(account)
  if(!count)return null
  const unknown=account.resetCredits?.countUnknown===true,title=unknown?claudeTitle(account,t,language):giftTitle(count,credits[0],t,language)
  return <span className="reset-gift" role="img" data-soon={expiresSoon(credits[0]) || undefined} title={title} aria-label={title}><IconGift width={12} height={12} aria-hidden="true"/>{count>1 && !unknown && <span aria-hidden="true">{count}</span>}</span>
}

/** All accounts' gifts in the folded Accounts heading, so a reset is seen without unfolding it. */
export function ResetGiftSummary() {
  const {t,language}=useI18n(),accounts=useApp(state=>state.accounts)
  const usable=accounts.map(account=>({account,...usableResetCredits(account)})).filter(row=>row.count)
  if(!usable.length)return null
  // Claude gives no count: its accounts show as « + » next to the counted ChatGPT resets.
  const counted=usable.filter(row=>row.account.resetCredits?.countUnknown!==true),claude=usable.filter(row=>row.account.resetCredits?.countUnknown===true)
  const count=counted.reduce((sum,row)=>sum+row.count,0),soonest=counted.flatMap(row=>row.credits).sort((a,b)=>(a.expiresAt ?? Infinity)-(b.expiresAt ?? Infinity))[0]
  const title=[...(counted.length?[`${counted.map(row=>row.account.label).join(', ')} · ${giftTitle(count,soonest,t,language)}`]:[]),
    ...(claude.length?[`${claude.map(row=>row.account.label).join(', ')} · ${t('resets de limite Claude disponibles','Claude limit resets available')}`]:[])].join(' | ')
  const shown=count?`${count}${claude.length?'+':''}`:''
  return <span className="reset-gift" role="img" data-soon={expiresSoon(soonest) || undefined} title={title} aria-label={title}><IconGift width={12} height={12} aria-hidden="true"/>{shown && <span aria-hidden="true">{shown}</span>}</span>
}

/** Settings: each reset with its expiry, and the action that spends the one expiring first. */
export function ResetCreditsSection({account}:{account:Account}) {
  const {t,language}=useI18n(),[busy,setBusy]=useState(false),{count,credits}=usableResetCredits(account)
  if(!count)return null
  if(account.resetCredits?.countUnknown)return <div className="reset-credits" role="group" aria-label={t('Resets de limite','Limit resets')}>
    <div className="reset-credits-head"><IconGift width={14} height={14} aria-hidden="true"/><span>{t('Resets de limite disponibles','Limit resets available')}</span></div>
    <ul className="reset-credits-list">
      <li>{t('À utiliser dans Claude : claude.ai › Réglages › Usage, ou /limit-reset dans Claude Code (par exemple /limit-reset fable).','Use them in Claude: claude.ai › Settings › Usage, or /limit-reset in Claude Code (for example /limit-reset fable).')}</li>
      <li data-soon={expiresSoon(credits[0]) || undefined}>{credits[0]?.expiresAt?t('Le dernier ','The last one ')+expiryText(credits[0],t,language):t('Claude ne communique ni leur nombre ni leurs dates à Apex.','Claude shares neither their number nor their dates with Apex.')}{account.resetCredits?.updatedAt?` · ${t(`vérifié par Claude ${relative(account.resetCredits.updatedAt)}`,`checked by Claude ${relative(account.resetCredits.updatedAt)}`)}`:''}</li>
    </ul>
  </div>
  const use=async():Promise<void>=>{
    const usage=accountUsageWindows(account).map(window=>`${window.label==='7 jours'?t('7 j','7 d'):window.label==='5 heures'?'5 h':t(window.label)} ${percent(window.utilization)}`).join(', ')
    const ask=t(`Utiliser un reset ChatGPT maintenant ? Les limites Codex repartent à zéro${usage?` (actuellement ${usage})`:''}. Celui qui expire en premier est utilisé.`,
      `Use a ChatGPT reset now? Codex limits go back to zero${usage?` (now ${usage})`:''}. The one expiring first is used.`)
    if(!window.confirm(ask))return
    setBusy(true)
    try {
      const outcome=await api.useResetCredit(account.id)
      toast(outcome==='reset'?t('Limites remises à zéro.','Limits reset.'):outcome==='alreadyRedeemed'?t('Ce reset avait déjà été pris en compte. Vérifie les limites.','This reset had already gone through. Check the limits.'):outcome==='nothingToReset'?t('Rien à remettre à zéro pour l’instant : le reset est conservé.','Nothing to reset yet: the reset is kept.'):t('Plus aucun reset disponible sur ce compte.','No reset left on this account.'),outcome==='noCredit'?'error':'info')
    } catch(error) {toast(t(`Reset non confirmé : ${(error as Error).message} Vérifie les limites avant de réessayer.`,`Reset not confirmed: ${(error as Error).message} Check the limits before retrying.`))}
    finally {setBusy(false)}
  }
  return <div className="reset-credits" role="group" aria-label={t('Resets offerts','Free resets')}>
    <div className="reset-credits-head"><IconGift width={14} height={14} aria-hidden="true"/><span>{count===1?t('1 reset offert','1 free reset'):t(`${count} resets offerts`,`${count} free resets`)}</span><span className="spacer"/>
      <button type="button" className="btn small" data-jarvis="never" disabled={busy} onClick={()=>void use()}>{busy?t('Reset…','Resetting…'):t('Utiliser un reset','Use a reset')}</button></div>
    {credits.length>0 && <ul className="reset-credits-list">{credits.map(credit=><li key={credit.id} data-soon={expiresSoon(credit) || undefined} title={credit.description}>{credit.title ?? t('Reset','Reset')} · {expiryText(credit,t,language)}</li>)}</ul>}
  </div>
}
