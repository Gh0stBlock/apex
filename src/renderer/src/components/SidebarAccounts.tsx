import {useEffect,useState} from 'react'
import {sanitizeFullQuotaUntil} from '../../../shared/quota'
import {currentUtilization,providerOf,type Account} from '../../../shared/types'
import {openAccounts,setFullQuota,setSidebarAccountsCollapsed,useApp} from '../store'
import {clockTime,isLimited,limitResetsAt,percent} from '../util'
import {Badge,UsageBar} from './Badge'
import {AbliterationBalanceSummary} from './AbliterationBilling'
import {ExperientialBalanceSummary} from './ExperientialBilling'
import {IconChevronDown,IconUsers} from './icons'
import {useI18n} from '../i18n'
import {accountScopedWindows,primaryAccountUsage} from '../../../shared/accountUsage'
import {ResetGift,ResetGiftSummary} from './ResetCredits'
import {ToggleRow} from './ui'

export function SidebarAccounts() {
  const {t}=useI18n()
  const accounts=useApp(state=>state.accounts)
  const collapsed=useApp(state=>state.prefs.sidebarAccountsCollapsed!==false)
  const rawFullQuotaUntil=useApp(state=>state.prefs?.fullQuotaUntil)
  const [tick,setTick]=useState(0)
  const activeUntil=sanitizeFullQuotaUntil(rawFullQuotaUntil)

  useEffect(()=>{
    if(activeUntil===undefined)return
    const delay=Math.min(60_000,Math.max(250,activeUntil-Date.now()+50))
    const timer=window.setTimeout(()=>setTick(n=>n+1),delay)
    return ()=>window.clearTimeout(timer)
  },[activeUntil,tick])

  const until=activeUntil===undefined?'':`${t('jusqu’à','until')} ${clockTime(Math.round(activeUntil/1000))}`
  const title=collapsed?t(`Afficher les ${accounts.length} comptes`,`Show ${accounts.length} accounts`):t('Replier les comptes','Collapse accounts')
  return <section className="sidebar-accounts">
    <button type="button" className="accounts-head" aria-expanded={!collapsed} aria-controls="sidebar-account-details" title={title} onClick={()=>void setSidebarAccountsCollapsed(!collapsed)}>
      <IconUsers width={14} height={14} aria-hidden="true"/><span>{t('Comptes')}</span>{collapsed && until && <span className="accounts-full-quota-on" title={`${t('Utiliser tout le quota','Use full quota')} ${until}`}><span aria-hidden="true">{`100 % · ${until.slice(-5)}`}</span><span className="visually-hidden">{`${t('Utiliser tout le quota','Use full quota')} ${until}`}</span></span>}<ResetGiftSummary/><span className="accounts-count" aria-hidden="true">{accounts.length}</span><IconChevronDown className="accounts-chevron" width={13} height={13} aria-hidden="true"/>
    </button>
    <div id="sidebar-account-details" hidden={collapsed}>
      {accounts.length>0 && (
        <ToggleRow small rowClassName="accounts-full-quota" checked={activeUntil!==undefined} onChange={value=>void setFullQuota(value)}>
          <span className="accounts-full-quota-copy">
            <span>{t('Utiliser tout le quota','Use full quota')}</span>
            {until && <span className="accounts-full-quota-until muted small">{until}</span>}
          </span>
        </ToggleRow>
      )}
      <button type="button" className="accounts-button" aria-label={t('Gérer les comptes','Manage accounts')} title={t('Gérer les comptes','Manage accounts')} onClick={()=>openAccounts(true)}>
        {accounts.map(account=><AccountLine key={account.id} account={account}/>)}
        {!accounts.length && <span className="muted small">{t('Ajouter un compte','Add an account')}</span>}
      </button>
    </div>
  </section>
}

function AccountLine({account:a}:{account:Account}) {
  const {t}=useI18n(),limited=isLimited(a),resets=limitResetsAt(a),window=primaryAccountUsage(a),scoped=a.loggedIn?accountScopedWindows(a):[]
  return <>
  <span className="account-line">
    <Badge account={a} size={16} dim={!a.loggedIn}/><span className="account-line-label">{a.label}</span><ResetGift account={a}/>
    {!a.loggedIn?<span className="muted small">{a.loginPending?t('connexion…','signing in…'):t('non connecté','signed out')}</span>:providerOf(a)==='experiential'?<ExperientialBalanceSummary account={a}/>:providerOf(a)==='abliteration' || providerOf(a)==='grok-api'?<AbliterationBalanceSummary account={a}/>:providerOf(a)==='grok' && !window?<span className="muted small">{t('connecté','connected')}</span>:limited?<span className="limit-text small">{t('limite','limit')}{resets?` · ${clockTime(resets)}`:''}</span>:<span className="account-line-usage" title={window?t(window.label):t('Limites non disponibles','Usage limits unavailable')} aria-label={window?`${t(window.label)} : ${percent(currentUtilization(window))}`:t('Limites non disponibles','Usage limits unavailable')}>{window && <small className="usage-window-label">{window.label==='5 heures'?'5 h':window.label==='7 jours'?t('7 j','7 d'):t(window.label)}</small>}<span className="small muted">{percent(currentUtilization(window))}</span><UsageBar value={currentUtilization(window)}/></span>}
  </span>
  {scoped.map(limit=>{const label=`${limit.label}${limit.sharePercent?` · ${t(`jusqu’à ${limit.sharePercent} % de l’hebdo`,`up to ${limit.sharePercent}% of weekly`)}`:''} : ${percent(limit.utilization)} · ${t('reprise','resets')} ${clockTime(limit.resetsAt)}`
    return <span key={limit.label} className="account-line account-line-scoped" title={label} aria-label={label}><span className="account-line-label">{limit.label}</span><span className="account-line-usage"><small className="usage-window-label">{t('7 j','7 d')}</small><span className="small muted">{percent(limit.utilization)}</span><UsageBar value={limit.utilization}/></span></span>})}
  </>
}
