import {interrupt,useApp} from '../store'
import {useI18n} from '../i18n'

/** Stops this conversation's local background work and engine. The response Stop stays separate. */
export function LocalStopButton({sessionId}:{sessionId:string}) {
  const {t}=useI18n(),stopping=useApp(s=>s.stopping[sessionId]==='local')
  const label=stopping?t('Arrêt en cours…','Stopping…'):t('Arrêter le travail local','Stop local work')
  return <button type="button" className="btn small" disabled={stopping} aria-busy={stopping} aria-label={label} title={t('Arrête les tâches en arrière-plan de cette conversation et son moteur local. Les sessions cloud ne sont pas concernées.','Stops this conversation’s background tasks and local engine. Cloud sessions are not affected.')} onClick={()=>void interrupt(sessionId,'local')}>{label}</button>
}
