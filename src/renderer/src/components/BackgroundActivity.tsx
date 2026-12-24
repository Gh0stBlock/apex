import type {BackgroundWorkState} from '../../../shared/types'
import {useI18n} from '../i18n'
import {AgentActivity} from './AgentActivity'
import {LocalStopButton} from './LocalStopButton'

export function BackgroundActivity({state,sessionId,canStop}:{state?:BackgroundWorkState;sessionId:string;canStop:boolean}) {
  const {t,language}=useI18n()
  if(!state?.count)return null
  // One task needs no count to open: its own words say what is going on.
  const only=!state.unconfirmed && state.count===1?state.tasks[0]?.label:undefined
  return <div className={`background-activity${state.unconfirmed?' unconfirmed':''}`}>
    <div className="background-activity-heading"><span role="status">{!state.unconfirmed && <AgentActivity small/>}<strong>{only ?? <>{state.count} {state.unconfirmed?t('tâche(s), suivi interrompu','task(s), tracking interrupted'):t('tâche(s) en arrière-plan','background task(s)')}</>}</strong></span>{canStop && <LocalStopButton sessionId={sessionId}/>}</div>
    <p className="small muted">{state.unconfirmed?t('La connexion au moteur est coupée. Leur fin n’est pas confirmée.','The engine connection closed. Completion is unconfirmed.'):t('En cours en arrière-plan. Tu peux continuer à écrire.','Running in the background. You can keep writing.')}{canStop?t(' Pour changer de compte, arrête d’abord ce travail local.',' To switch account, stop this local work first.'):''}{state.lastSignalAt?` · ${t('Dernier signal','Last signal')} ${new Intl.DateTimeFormat(language==='en'?'en-GB':'fr-FR',{timeStyle:'medium'}).format(state.lastSignalAt)}`:''}</p>
    {!only && !!state.tasks.length && <details><summary>{t('Voir les tâches','View tasks')}</summary><ul>{state.tasks.map(task=><li key={task.id}>{task.label}</li>)}</ul></details>}
  </div>
}
