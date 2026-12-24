import {useEffect, useState} from 'react'
import {routineOpen, routinesNeedingUser, scheduleText, type RoutineHealth, type RoutineView, type ServiceView} from '../../../shared/localRoutines'
import {api, select, toast, useApp} from '../store'
import {useI18n} from '../i18n'

const ORDER: Record<RoutineHealth, number> = {bad: 0, unsure: 1, waiting: 2, running: 3, ok: 4, new: 4, off: 5}
const LABELS: Record<RoutineHealth, [string, string]> = {
  bad: ['À vérifier', 'Needs a look'], unsure: ['Sans verdict', 'No verdict'], waiting: ['En attente', 'Waiting'], running: ['En cours', 'Running'],
  ok: ['OK', 'OK'], new: ['Pas encore lancée', 'Not run yet'], off: ['Désactivée', 'Off']
}

/** Everything Apex starts by itself: routines, relaunches at each opening, then what starts outside Apex, named by `services.json`. */
export function RoutinesList({close}: {close: () => void}) {
  const {t, language} = useI18n()
  const view = useApp(state => state.routines), sessions = useApp(state => state.sessions)
  const [services, setServices] = useState<ServiceView[]>([])
  const [pending, setPending] = useState('')
  useEffect(() => {
    let active = true
    void api.launchdJobs().then(jobs => {if (active) setServices(jobs)}).catch(() => undefined)
    return () => {active = false}
  }, [])
  const english = language === 'en', locale = english ? 'en-GB' : 'fr-FR'
  const when = (at: number) => {
    const day = (value: number) => {const date = new Date(value); return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()}
    const days = Math.round((day(at) - day(Date.now())) / 86_400_000), time = new Intl.DateTimeFormat(locale, {timeStyle: 'short'}).format(at)
    return days === 0 ? time : days === 1 ? `${t('demain', 'tomorrow')} ${time}` : days === -1 ? `${t('hier', 'yesterday')} ${time}` : new Intl.DateTimeFormat(locale, {weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'}).format(at)
  }
  const open = (id: string) => {close(); void select(id)}
  const act = async (id: string, action: 'on' | 'off' | 'run') => {
    setPending(id)
    try {await api.routineAction(id, action)} catch (error) {toast(error instanceof Error ? error.message : String(error))} finally {setPending('')}
  }
  const label = (health: RoutineHealth) => t(...LABELS[health])
  // `off` covers two cases: the user switched it off, or a one-time routine has done its run.
  const stateText = (item: RoutineView) => item.health === 'off' && item.enabled ? t('Terminée', 'Finished') : label(item.health)
  const routines = [...view.routines].sort((a, b) => ORDER[a.health] - ORDER[b.health] || (a.next ?? Infinity) - (b.next ?? Infinity))
  const live = routines.filter(item => item.health !== 'off'), rest = routines.filter(item => item.health === 'off')
  const running = routines.filter(item => item.health === 'running').length
  const needed = routinesNeedingUser(view), unsure = routines.filter(item => item.health === 'unsure').length, next = Math.min(...routines.map(item => item.next ?? Infinity))
  const detail = (item: RoutineView) => {
    const last = item.runs.at(-1)
    return [sessions.find(session => session.id === item.targetId)?.title, item.at === undefined ? scheduleText(item, english) : t('Une fois', 'Once'),
      item.next && `${t('prochaine', 'next')} ${when(item.next)}`, last && !routineOpen(last) && `${t('dernière', 'last')} ${when(last.endedAt ?? last.at)}`, last?.resumed && t('relancée après une coupure', 'relaunched after an interruption')].filter(Boolean).join(' · ')
  }
  const row = (item: RoutineView) => <li key={item.id} className={item.health === 'off' ? 'off' : undefined}>
    <span className={`dot ${item.health}`} aria-hidden="true" />
    <div className="routines-text">
      <span className="routines-name"><button type="button" className="activity-conversation" title={t('Ouvrir la conversation', 'Open the conversation')} onClick={() => open(item.targetId)}>{item.name}</button><span className={`routines-state ${item.health}`}>{stateText(item)}</span></span>
      <span className="small muted">{detail(item)}</span>
      {item.note && <span className={`small ${item.health === 'bad' ? 'routines-bad' : 'muted'}`}>{item.note}</span>}
    </div>
    <span className="routines-history" aria-hidden="true">{item.runs.map(run => <span key={run.at} className={`dot ${run.noVerdict ? 'unsure' : run.state === 'ko' ? 'bad' : routineOpen(run) ? 'running' : 'ok'}`} title={[when(run.at), run.note].filter(Boolean).join(' · ')} />)}</span>
    <button type="button" className="btn small" disabled={pending === item.id || item.health === 'running'} onClick={() => void act(item.id, 'run')}>{t('Lancer', 'Run now')}</button>
    <input type="checkbox" role="switch" className="switch-input switch-sm" checked={item.enabled} disabled={pending === item.id} aria-label={t(`Activer ${item.name}`, `Turn on ${item.name}`)} onChange={event => void act(item.id, event.target.checked ? 'on' : 'off')} />
  </li>
  const named = new Map(view.names?.map(item => [item.label, item])), elsewhere = (view.names ?? []).filter(item => item.when && !services.some(service => service.label === item.label))
  if (!routines.length && !view.launch.length && !view.problem && !services.length && !elsewhere.length)
    return <div className="recurrences-empty">{t('Aucune routine. Demande à un agent, par exemple : « tous les jours à 16:30, vérifie… ».', 'No routines. Ask an agent, for example: “every day at 16:30, check…”.')}</div>
  return <div className="routines">
    <p className="routines-summary" role="status"><span className={`dot ${needed ? 'bad' : unsure ? 'unsure' : 'ok'}`} aria-hidden="true" />
      <strong>{needed ? t(`${needed} à vérifier`, `${needed} need${needed === 1 ? 's' : ''} you`) : unsure ? t(`${unsure} sans verdict`, `${unsure} without a verdict`) : t('Tout va bien', 'All good')}</strong>
      <span className="muted">{[live.length && t(`${live.length} routine${live.length > 1 ? 's' : ''} active${live.length > 1 ? 's' : ''}`, `${live.length} active routine${live.length > 1 ? 's' : ''}`), running && t(`${running} en cours`, `${running} running`), Number.isFinite(next) && `${t('prochaine', 'next')} ${when(next)}`].filter(Boolean).join(' · ')}</span></p>
    {view.problem && <div role="alert" className="notice error">{view.problem}</div>}
    {live.length > 0 && <ul className="routines-rows">{live.map(row)}</ul>}
    {view.launch.length > 0 && <section><h3>{t('À chaque ouverture d’Apex', 'Every time Apex opens')}</h3>
      <ul className="routines-rows">{view.launch.map(item => <li key={item.id}>
        <span className={`dot ${item.health}`} role="img" aria-label={label(item.health)} />
        <div className="routines-text"><button type="button" className="activity-conversation" onClick={() => open(item.id)}>{item.title}</button>
          <span className={`small ${item.note ? 'routines-bad' : 'muted'}`}>{item.note ?? (item.at ? `${t('relancée', 'relaunched')} ${when(item.at)}` : label('new'))}</span></div>
      </li>)}</ul></section>}
    {rest.length > 0 && <details><summary>{t(`Terminées ou désactivées (${rest.length})`, `Finished or off (${rest.length})`)}</summary><ul className="routines-rows">{rest.map(row)}</ul></details>}
    {services.length + elsewhere.length > 0 && <details open><summary>{t(`Hors d’Apex (${services.length + elsewhere.length}), lancés par macOS ou un serveur`, `Outside Apex (${services.length + elsewhere.length}), run by macOS or a server`)}</summary>
      <ul className="routines-rows">{services.map(item => <li key={item.label} className={item.health === 'off' ? 'off' : undefined}>
        <span className={`dot ${item.health === 'bad' ? 'unsure' : item.health}`} role="img" aria-label={item.health === 'off' ? label('off') : item.note ?? 'OK'} />
        <div className="routines-text"><span title={item.label}>{named.get(item.label)?.name ?? item.label}</span><span className="small muted">{[item.when, item.health === 'off' ? label('off') : item.note].filter(Boolean).join(' · ')}</span></div>
      </li>)}{elsewhere.map(item => <li key={item.label}>
        <span className="dot new" role="img" aria-label={t('État non suivi ici', 'State not tracked here')} title={t('État non suivi ici', 'State not tracked here')} />
        <div className="routines-text"><span title={item.label}>{item.name}</span><span className="small muted">{item.when}</span></div>
      </li>)}</ul></details>}
  </div>
}
