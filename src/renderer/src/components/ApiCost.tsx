import {useMemo} from 'react'
import {API_PRICING_DATE,API_PRICING_SOURCES,estimateApiCost,type CostRange,type PricingProvider} from '../../../shared/apiCost'
import type {TokenUsage} from '../../../shared/tokenUsage'
import type {Provider} from '../../../shared/types'
import {EXPERIENTIAL_CONSOLE} from '../../../shared/experiential'
import {api} from '../store'
import {useI18n} from '../i18n'

const SOURCE_LABELS:Record<PricingProvider,string>={claude:'Anthropic',openai:'OpenAI',google:'Google AI',abliteration:'Abliteration',xai:'xAI'}

export function ApiCost({usage,simulationModel,provider}:{usage:TokenUsage;simulationModel?:string;provider?:Provider}) {
  const {t,language}=useI18n()
  const quote=useMemo(()=>estimateApiCost(usage,simulationModel),[usage,simulationModel])
  const money=useMemo(()=>new Intl.NumberFormat(language==='en'?'en-US':'fr-FR',{style:'currency',currency:'USD',currencyDisplay:'narrowSymbol',minimumFractionDigits:2,maximumFractionDigits:4}),[language])
  const number=useMemo(()=>new Intl.NumberFormat(language==='en'?'en-US':'fr-FR'),[language])
  const usd=(value:number)=>value>0 && value<.0001?`< ${money.format(.0001)}`:money.format(value)
  const amount=(value:CostRange)=>Math.abs(value.max-value.min)<1e-10?usd(value.min):`${usd(value.min)} ${t('à','to')} ${usd(value.max)}`
  if(!usage.total)return null
  if(provider==='experiential')return <div className="api-cost small muted">{t('Le coût facturé dépend de la route Experiential, des promotions et de ton forfait.','Billed cost depends on the Experiential route, promotions and your plan.')} <button type="button" className="api-cost-source" onClick={()=>void api.openExternal(EXPERIENTIAL_CONSOLE)}>{t('Voir les crédits et coûts API','View API credits and costs')} ↗</button></div>
  if(quote.invalid || !quote.models.length || quote.unpricedTokens===usage.total) {
    const knownModels=quote.invalid?[]:Object.keys(usage.byModel ?? {}).length?Object.keys(usage.byModel ?? {}):simulationModel?[simulationModel]:[]
    return <div className="api-cost small muted">{knownModels.length
      ? t(`Équivalent API indisponible : aucun tarif API officiel connu pour ${knownModels.join(', ')}.`,`API equivalent unavailable: no published official API rate for ${knownModels.join(', ')}.`)
      : t('Équivalent API indisponible : modèle ou tarif non identifié pour ce comptage.','API equivalent unavailable: model or rate not identified for this count.')}</div>
  }
  const categories=[['input',t('Entrée','Input')],['output',t('Sortie','Output')],['cacheRead',t('Cache lu','Cache read')],['cacheWrite',t('Cache créé','Cache write')]] as const
  const providers=[...new Set(quote.models.map(model=>model.price.provider))]
  const cacheProviders=[...new Set(quote.models.filter(model=>model.cacheDurationUnknown).map(model=>model.price.provider))]
  const cacheWindow=cacheProviders.length===1 && cacheProviders[0]==='claude'?' (5 min / 1 h)':cacheProviders.length===1 && cacheProviders[0]==='openai'?' (30 min / 12 h)':''
  return <section className="api-cost" aria-label={t('Estimation du coût API','Estimated API cost')}>
    <div className="api-cost-heading"><strong>{t(quote.partial?'Sous-total API estimé':'Équivalent API estimé',quote.partial?'Estimated API subtotal':'Estimated API equivalent')}</strong><strong>≈ {amount(quote.total)}</strong></div>
    {quote.simulation && <p className="api-cost-note">{t(`Simulation au tarif du modèle actuel (${simulationModel}). Le modèle de cet ancien comptage n’est pas enregistré ; les sous-agents peuvent avoir d’autres tarifs.`,`Simulation at the current model’s rate (${simulationModel}). This older count has no recorded model; subagents may have different rates.`)}</p>}
    <dl className="api-cost-breakdown">{categories.map(([key,label])=>{
      const priced=quote.models.filter(model=>model.price.rates[key]!==undefined).reduce((sum,model)=>sum+model.tokens[key],0)
      return <div key={key}><dt>{label} <span className="muted">· {number.format(usage[key])}</span></dt><dd>{priced<usage[key]?(priced?`${amount(quote.parts[key])} + ?`:t('Non chiffré','Unpriced')):amount(quote.parts[key])}</dd></div>
    })}</dl>
    {quote.unpricedTokens>0 && <p className="api-cost-note">{t(`${number.format(quote.unpricedTokens)} tokens sans tarif identifié, non compris dans ce sous-total.`,`${number.format(quote.unpricedTokens)} tokens without an identified rate, excluded from this subtotal.`)}</p>}
    {usage.partial && <p className="api-cost-note">{t('Comptage partiel : estimation limitée aux tokens rapportés.','Partial count: estimate covers reported tokens only.')}</p>}
    {(quote.models.some(model=>model.cacheDurationUnknown) || quote.models.some(model=>model.longContextUnknown)) && <p className="api-cost-note">{t(`Fourchette : durée du cache${cacheWindow} ou contexte par appel inconnu. Les tokens cumulés ne sont pas tous supposés appartenir à un seul appel.`,`Range: unknown cache lifetime${cacheWindow} or per-request context size. Cumulative tokens are not assumed to belong to one request.`)}</p>}
    <details className="api-cost-rates"><summary>{t('Tarifs appliqués','Applied rates')}</summary>{quote.models.map((model,index)=><div className="api-model-rate" key={`${model.model}:${index}`}><strong>{model.model}</strong><span>{t('Par million de tokens','Per million tokens')} : {t('entrée','input')} {usd(model.price.rates.input)} · {t('sortie','output')} {usd(model.price.rates.output)}{model.price.rates.cacheRead!==undefined?` · ${t('cache lu','cache read')} ${usd(model.price.rates.cacheRead)}`:''}{model.price.rates.cacheWrite!==undefined?` · ${t('cache créé','cache write')} ${amount({min:model.price.rates.cacheWrite,max:model.price.rates.cacheWriteLong ?? model.price.rates.cacheWrite})}`:''}</span>{model.longContextUnknown && model.price.long && <span>{t('Contexte long possible au-delà de','Long context possible above')} {number.format(model.price.threshold!)} : {t('entrée','input')} {usd(model.price.long.input)} · {t('sortie','output')} {usd(model.price.long.output)} · {t('voir les tarifs complets à la source','see the complete rates at the source')}.</span>}</div>)}</details>
    <p className="api-cost-note">{t(`Tarifs API Standard USD du ${API_PRICING_DATE}, hors Fast, frais d’outils, taxes et remises. Ce n’est pas une facture d’abonnement.`,`Standard API USD rates checked ${API_PRICING_DATE}, excluding Fast, tool fees, taxes and discounts. This is not a subscription bill.`)} {providers.map(provider=><button type="button" className="api-cost-source" key={provider} onClick={()=>void api.openExternal(API_PRICING_SOURCES[provider])}>{SOURCE_LABELS[provider]} ↗</button>)}</p>
  </section>
}
