import type {ResponseModelEvidence} from '../../../shared/responseModels'
import {prettyModel} from '../util'
import {useI18n} from '../i18n'

function label(model:string):string {
  const id=model.split('/').at(-1)!,name=prettyModel(id).replace(/^Gpt\b/,'GPT')
  if(/^gemini-/i.test(id))return id.split('-').map(part=>part.charAt(0).toUpperCase()+part.slice(1)).join(' ')
  return /^(?:claude|opus|sonnet|haiku|fable)(?:-|\[|$)/i.test(id)?`Claude · ${name}`:/^(?:gpt|codex|o[134])(?:-|$)/i.test(id)?`OpenAI · ${name}`:name
}
export function ResponseModelBadges({evidence,pending=false}:{evidence:ResponseModelEvidence;pending?:boolean}) {
  const {t}=useI18n()
  if(!evidence.models.length)return <span className="response-model-badges"><span className="response-model-badge unknown" title={t('Aucun modèle enregistré pour cette réponse. Le modèle choisi aujourd’hui ne permet pas de l’identifier.','No model is recorded for this response. The current selection cannot identify it.')}>{pending?t('Modèle en attente','Model pending'):t('Modèle non enregistré','Model not recorded')}</span></span>
  const title=[evidence.scope==='configured'?t('Modèle configuré dans le moteur pour ce message','Model configured in the engine for this message'):evidence.scope==='turn'?t('Modèles comptabilisés pour ce tour, sous-agents inclus','Models counted for this turn, including subagents'):t('Modèle enregistré pour cette réponse','Model recorded for this response'),...evidence.models].join('\n')
  return <span className="response-model-badges" aria-label={t('Modèle de la réponse','Response model')} title={title}>
    {evidence.models.slice(0,3).map(model=><span key={model} className="response-model-badge" data-model={model}>{evidence.scope==='turn'?t('Tour · ','Turn · '):''}{label(model)}</span>)}
    {evidence.models.length>3 && <span className="response-model-badge">+{evidence.models.length-3}</span>}
  </span>
}
