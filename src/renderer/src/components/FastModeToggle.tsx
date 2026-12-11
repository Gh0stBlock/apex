import type {Account} from '../../../shared/types'
import {fastModeAvailable, type FastModeStatus} from '../../../shared/fastMode'
import {useI18n} from '../i18n'

export function FastModeToggle({account,model,checked,status,pending,onChange}:{account:Account | undefined;model:string;checked:boolean;status?:FastModeStatus;pending:boolean;onChange:(checked:boolean)=>void}) {
  const {t}=useI18n()
  const available=fastModeAvailable(account,model)
  if(!available && !checked) return null
  const detail=[t('Réponses plus rapides, facturées à part en crédits d’usage (argent réel), à un tarif plus élevé, hors abonnement.','Faster responses, billed separately to usage credits (real money) at a higher rate, outside your subscription.'),
    t('Compatible avec le mode Plan. Le changement s’applique au prochain tour.','Works with Plan mode. Changes apply to the next turn.'),
    ...(checked && status?.state==='cooldown'?[t('Limite temporaire : vitesse normale pendant la pause Anthropic.','Temporary limit: standard speed during the Anthropic cooldown.')]:[]),
    ...(!available && checked?[t('Actuellement indisponible. Tu peux désactiver ce choix.','Currently unavailable. You can switch this preference off.')]:[])].join('\n')
  return <label className={`fast-mode-toggle${checked?' selected':''}${status?.state==='cooldown'?' cooldown':''}`} title={detail}>
    <input type="checkbox" role="switch" aria-label={t('Mode rapide','Fast mode')} aria-description={detail} checked={checked} disabled={pending} onChange={event=>onChange(event.target.checked)}/>
    <span aria-hidden="true">↯</span><span>{t('Rapide','Fast')}</span>
  </label>
}
