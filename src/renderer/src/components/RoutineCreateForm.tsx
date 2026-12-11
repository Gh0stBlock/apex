import {useEffect, useRef, useState} from 'react'
import {DEFAULT_MODEL, type Account} from '../../../shared/types'
import {routineCron, type RoutineCreateInput, type RoutineCreateOptions, type RoutineCreateResult, type RoutineFrequency} from '../../../shared/routines'
import {api, useApp} from '../store'
import {useI18n} from '../i18n'
import {modelOptionLabel, prettyModel, previousModelValues} from '../util'

export function RoutineCreateForm({accounts, accountId, onAccount, onCreated, onBusy, onVerify}: {
  accounts: Account[]; accountId: string; onAccount(id: string): void; onCreated(result: RoutineCreateResult): void;
  onBusy(busy: boolean): void; onVerify(): void
}) {
  const {t} = useI18n()
  const defaultModel = useApp((state) => state.prefs.defaultModel)
  const account = accounts.find((account) => account.id === accountId)
  const [name, setName] = useState(''), [prompt, setPrompt] = useState('')
  const [frequency, setFrequency] = useState<RoutineFrequency>('daily')
  const [time, setTime] = useState('09:00'), [weekday, setWeekday] = useState(1)
  const [localTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone)
  const [timezone, setTimezone] = useState(localTimezone)
  const [repositories, setRepositories] = useState(''), [environmentId, setEnvironmentId] = useState('')
  const [model, setModel] = useState(defaultModel || DEFAULT_MODEL)
  const [enabled, setEnabled] = useState(true), [connectorIds, setConnectorIds] = useState<string[]>([])
  const [options, setOptions] = useState<RoutineCreateOptions | null>(null), [revision, setRevision] = useState(0)
  const [loading, setLoading] = useState(false), [busy, setBusy] = useState(false)
  const [error, setError] = useState(''), [uncertain, setUncertain] = useState(false)
  const requestId = useRef(crypto.randomUUID()), sending = useRef(false)
  const changed = () => {requestId.current = crypto.randomUUID(); setError('')}
  useEffect(() => {
    let active = true
    setLoading(true); setOptions(null); setError(''); setConnectorIds([])
    setEnvironmentId(account?.cloudEnvId ?? '')
    const models = account?.models?.filter((model) => model.value !== 'default') ?? []
    setModel(models.some((model) => model.value === defaultModel) || !models.length ? defaultModel : models[0].value)
    requestId.current = crypto.randomUUID()
    void api.routineCreateOptions(accountId).then((value) => {
      if (!active) return
      setOptions(value); setEnvironmentId(value.environmentId); setConnectorIds(value.connectors.map((connector) => connector.id))
    }).catch((error) => {if (active) setError(error.message)}).finally(() => {if (active) setLoading(false)})
    return () => {active = false}
  }, [accountId, revision])
  const zones = [...new Set([localTimezone, timezone, 'America/New_York', 'Europe/Paris', 'UTC'])]
  const zoneLabel = (zone: string) => zone === 'America/New_York' ? 'New York' : zone === 'Europe/Paris' ? 'Paris' : zone
  let cron = ''
  try {cron = routineCron({frequency, time, weekday, timezone})} catch { /* incomplete time input */ }
  const submit = async () => {
    if (sending.current || uncertain) return
    sending.current = true; setBusy(true); onBusy(true); setError('')
    const input: RoutineCreateInput = {requestId: requestId.current, accountId, name, prompt, frequency, time, weekday, timezone, repositories, environmentId, model, connectorIds, enabled}
    try {
      const response = await api.createRoutine(input)
      if (response.created) onCreated(response.result)
      else {setUncertain(true); setError(t('Création non confirmée. Vérifie la liste avant de recréer la routine.', 'Creation not confirmed. Check the list before creating the routine again.'))}
    } catch (error) {setError((error as Error).message); requestId.current = crypto.randomUUID()}
    finally {sending.current = false; setBusy(false); onBusy(false)}
  }
  const models = account?.models?.filter((model) => model.value !== 'default') ?? []
  const previous = previousModelValues(models)
  return <form className="routine-create-form" onSubmit={(event) => {event.preventDefault(); void submit()}}>
    <fieldset disabled={busy || uncertain}>
      <label>{t('Compte', 'Account')}<select className="field" aria-label={t('Compte de la nouvelle routine', 'New routine account')} value={accountId} onChange={(event) => {changed(); onAccount(event.target.value)}}>{accounts.map((account) => <option key={account.id} value={account.id}>{account.letter} · {account.label}</option>)}</select></label>
      <label>{t('Nom', 'Name')}<input className="field" aria-label={t('Nom de la routine', 'Routine name')} autoFocus required maxLength={100} value={name} placeholder={t('Ex. Revue quotidienne des bugs', 'E.g. Daily bug review')} onChange={(event) => {changed(); setName(event.target.value)}} /></label>
      <label>{t('Instructions', 'Instructions')}<textarea className="field" aria-label={t('Instructions de la routine', 'Routine instructions')} required maxLength={20000} rows={4} value={prompt} placeholder={t('Décris ce que Claude doit faire à chaque exécution…', 'Describe what Claude should do on every run…')} onChange={(event) => {changed(); setPrompt(event.target.value)}} /></label>
      <div className="routine-schedule-fields">
        <label>{t('Fréquence', 'Frequency')}<select className="field" aria-label={t('Fréquence', 'Frequency')} value={frequency} onChange={(event) => {changed(); setFrequency(event.target.value as RoutineFrequency)}}><option value="hourly">{t('Toutes les heures', 'Hourly')}</option><option value="daily">{t('Tous les jours', 'Daily')}</option><option value="weekdays">{t('Du lundi au vendredi', 'Weekdays')}</option><option value="weekly">{t('Toutes les semaines', 'Weekly')}</option></select></label>
        {frequency === 'weekly' && <label>{t('Jour', 'Day')}<select className="field" aria-label={t('Jour', 'Day')} value={weekday} onChange={(event) => {changed(); setWeekday(Number(event.target.value))}}>{['Dimanche','Lundi','Mardi','Mercredi','Jeudi','Vendredi','Samedi'].map((day, index) => <option key={day} value={index}>{t(day, ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][index])}</option>)}</select></label>}
        <label>{t('Heure', 'Time')}<input className="field" type="time" aria-label={t('Heure', 'Time')} value={time} required onChange={(event) => {changed(); setTime(event.target.value)}} /></label>
        <label>{t('Fuseau', 'Timezone')}<select className="field" aria-label={t('Fuseau horaire', 'Timezone')} value={timezone} onChange={(event) => {changed(); setTimezone(event.target.value)}}>{zones.map((zone) => <option key={zone} value={zone}>{zoneLabel(zone)}</option>)}</select></label>
      </div>
      <p className="routine-cron-preview small muted">{cron ? <><code>{cron}</code> UTC · {t('programmation UTC fixe', 'fixed UTC schedule')}</> : t('Choisis une heure valide.', 'Choose a valid time.')}{frequency === 'hourly' && ` · ${t('Seules les minutes sont utilisées.', 'Only the minutes are used.')}`}</p>
      <details className="routine-advanced"><summary>{t('Dépôts, modèle et connexions', 'Repositories, model and connections')}</summary>
        <label>{t('Dépôts GitHub (facultatif)', 'GitHub repositories (optional)')}<input className="field" aria-label={t('Dépôts GitHub', 'GitHub repositories')} value={repositories} placeholder="owner/repo, owner/other-repo" onChange={(event) => {changed(); setRepositories(event.target.value)}} /></label>
        <label>{t('Environnement cloud', 'Cloud environment')}<input className="field mono" aria-label={t('Environnement cloud', 'Cloud environment')} value={environmentId} placeholder="env_…" onChange={(event) => {changed(); setEnvironmentId(event.target.value)}} /></label>
        <label>{t('Modèle', 'Model')}<select className="field" aria-label={t('Modèle de la routine', 'Routine model')} value={model} onChange={(event) => {changed(); setModel(event.target.value)}}>{!models.some((option) => option.value === model) && <option value={model}>{prettyModel(model)}</option>}{models.filter((option) => !previous.has(option.value)).map((option) => <option key={option.value} value={option.value}>{modelOptionLabel(option, true)}</option>)}{previous.size > 0 && <optgroup label={t('Versions précédentes', 'Previous versions')}>{models.filter((option) => previous.has(option.value)).map((option) => <option key={option.value} value={option.value}>{modelOptionLabel(option, true)}</option>)}</optgroup>}</select></label>
        <div className="routine-connector-list"><strong>{t('Connecteurs', 'Connectors')}</strong>{loading ? <span className="muted small">{t('Chargement…', 'Loading…')}</span> : options?.connectors.length ? options.connectors.map((connector) => <label className="toggle-row" key={connector.id}><span className="toggle-row-text">{connector.name}</span><input type="checkbox" role="switch" className="switch-input switch-sm" checked={connectorIds.includes(connector.id)} onChange={(event) => {changed(); setConnectorIds((ids) => event.target.checked ? [...ids, connector.id] : ids.filter((id) => id !== connector.id))}} /></label>) : <span className="muted small">{t('Aucun connecteur chargé', 'No connectors loaded')}</span>}
        {options?.connectorError && <span className="small muted">{options.connectorError}</span>}<button type="button" className="btn small" disabled={loading} onClick={() => setRevision((revision) => revision + 1)}>{t('Actualiser les connexions', 'Refresh connections')}</button></div>
      </details>
      <label className="toggle-row"><span className="toggle-row-text">{t('Activer cette routine', 'Enable this routine')}</span><input type="checkbox" role="switch" className="switch-input switch-sm" checked={enabled} onChange={(event) => {changed(); setEnabled(event.target.checked)}} /></label>
    </fieldset>
    {error && <p className="notice error" role="alert">{error}</p>}
    <div className="routine-create-actions"><span className="muted small">{loading ? t('Chargement des connexions du compte…', 'Loading account connections…') : t('Exécution dans le cloud du compte choisi.', 'Runs in the selected account’s cloud.')}</span><span className="spacer" />{uncertain ? <button type="button" className="btn" onClick={onVerify}>{t('Vérifier la liste', 'Check the list')}</button> : <button className="btn primary" type="submit" disabled={busy || loading || !options || !name.trim() || !prompt.trim() || !cron || !environmentId}>{busy ? t('Création…', 'Creating…') : `${t('Créer sur', 'Create on')} ${account?.letter ?? ''}`}</button>}</div>
  </form>
}
