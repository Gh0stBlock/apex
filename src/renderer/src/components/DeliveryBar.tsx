import {useCallback,useEffect,useId,useMemo,useRef,useState} from 'react'
import {CORE_CONFIG} from '../../../core/config'
import {DELIVERY_STAGES,deliveryCounts,shouldShowAutofix,type DeliveryEnvironment,type DeliveryItem,type DeliveryProof,type DeliveryRepository,type DeliverySnapshot,type DeliveryStage} from '../../../shared/delivery'
import {isModuleEnabled} from '../../../shared/modules'
import {sessionById} from '../sessionIndex'
import {api,select,toast,useApp} from '../store'
import {useI18n} from '../i18n'
import {dateLocale} from '../time'
import {IconCheck,IconChevronDown,IconClock,IconFolder,IconSearch} from './icons'
import './delivery.css'

const names:Record<DeliveryStage,[string,string]>={local:['Local','Local'],pr:['PR envoyée','PR sent'],validated:['Validée','Approved'],dev:['Sur dev','On dev'],staging:['Staging','Staging'],production:['Production','Production']}
const proofNames:Record<DeliveryProof,[string,string]>={confirmed:['Confirmé','Confirmed'],pending:['En attente','Pending'],blocked:['Bloqué','Blocked'],unknown:['Non vérifié','Unverified'],na:['Non applicable','Not applicable']}
const saved=(key:string,fallback:string)=>{try{return localStorage.getItem(`apex.delivery.${key}`) ?? fallback}catch{return fallback}}
const remember=(key:string,value:string)=>{try{localStorage.setItem(`apex.delivery.${key}`,value)}catch { /* Reading delivery state never depends on saving UI preferences. */ }}

function EnvironmentStatus({label,value,stale}:{label:string;value:DeliveryEnvironment;stale:boolean}) {
  const {t,language}=useI18n()
  const status=value.unavailable?'unknown':value.latest?.state ?? 'unknown'
  const state=status==='success'?t('Déployé','Deployed'):['failure','error'].includes(status)?t('Échec','Failed'):['pending','queued','in_progress'].includes(status)?t('Déploiement en cours','Deploying'):t('Non vérifié','Unverified')
  return <div className="delivery-environment" data-state={stale?'unknown':status}>
    <span className="delivery-environment-dot" aria-hidden="true"/>
    <div><strong>{label}</strong><span>{stale?t('Dernier état connu','Last known status'):state}{value.branch?` · ${value.branch}`:''}</span></div>
    <div className="delivery-environment-version">{value.active?<><code title={value.active.sha}>{value.active.sha.slice(0,7)}</code><small>{new Date(value.active.at).toLocaleString(language==='en'?'en-GB':'fr-FR',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})}</small></>:<small>{t('Version active non confirmée','Active version unconfirmed')}</small>}</div>
    {value.active?.url && <button type="button" className="delivery-environment-link" aria-label={`${t('Ouvrir','Open')} ${label}`} onClick={()=>void api.openExternal(value.active!.url!)}>↗</button>}
  </div>
}
function WorkRow({item,stale,showAutofix}:{item:DeliveryItem;stale:boolean;showAutofix:boolean}) {
  const {t,language}=useI18n(),stage=t(...names[item.stage])
  const note=shouldShowAutofix(showAutofix,item.autofix)?item.autofix:undefined
  const gradeTitle=note?[t('Niveau de risque Autofix publié, pas une note de qualité.','Published Autofix risk level, not a quality score.'),note.binding==='matched'?t('Note liée au commit actuel.','Note bound to the current commit.'):note.binding==='older'?t('Note d’un ancien commit.','Note from an older commit.'):note.binding==='conflict'?t('Notes incohérentes, vérifier la PR.','Conflicting grades, check the PR.'):t('Validité pour le commit actuel non confirmée.','Applicability to the current commit is unconfirmed.')].join(' '):''
  const mine=item.mineReasons.map(reason=>reason==='author'?t('PR créée par vous','PR authored by you'):reason==='assigned'?t('PR qui vous est assignée','PR assigned to you'):reason==='conversation'?t('Fil Apex identifié comme origine','Originating Apex conversation'):t('Travail local sur ce Mac','Local work on this Mac')).join(', ')
  return <li className="delivery-work" data-stage={item.stage} data-stale={stale && !!item.number}>
    <div className="delivery-work-content">
      <div className="delivery-work-title">{item.number && <span className="delivery-pr-number">#{item.number}</span>}<strong title={item.title}>{item.title.replace(/^(?:feat|fix|chore|perf|refactor|docs|test|build|ci)(?:\([^)]*\))?:\s*/i,'')}</strong></div>
      <div className="delivery-work-meta"><span className="delivery-owner" title={item.assignees.length?`${t('Assignée à','Assigned to')} ${item.assignees.join(', ')}`:''}>{item.local?t('Ce Mac','This Mac'):item.assignees.join(', ') || item.author || t('Responsable non fourni','Owner unavailable')}</span><code title={item.local?.path ?? item.branch}>{item.branch}</code>{item.mine && <span className="delivery-mine-tag" title={mine}>{t('Moi','Mine')}</span>}{!!item.number && item.updatedAt>0 && <time dateTime={new Date(item.updatedAt).toISOString()} title={`${item.merged?t('Fusion de la PR','PR merge'):t('Mise à jour de la PR','PR update')} : ${new Date(item.updatedAt).toLocaleString(dateLocale(language))}`}>{new Date(item.updatedAt).toLocaleString(language==='en'?'en-GB':'fr-FR',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})}</time>}</div>
      <div className="delivery-work-flags">
        {item.local && <span>{item.local.changed+item.local.untracked>0?`${item.local.changed+item.local.untracked} ${t('fichier(s) modifié(s)','changed file(s)')}`:t('Branche locale, sans PR identifiée','Local branch, no identified PR')}{item.local.ahead!==undefined?` · ${item.local.ahead} ${t('commit(s) en avance sur la référence locale','commit(s) ahead of the local tracking ref')}`:''}</span>}
        {item.draft && <span>{t('Brouillon','Draft')}</span>}
        {item.blocked && <span className="delivery-flag-blocked">{t('Blocage GitHub','GitHub blocker')}</span>}
        {!item.merged && item.checks==='SUCCESS' && item.proofs.validated!=='confirmed' && <span>{t('Checks verts, revue à confirmer','Checks passed, review unconfirmed')}</span>}
        {item.merged && item.stage==='pr' && <span>{t('Fusionnée, inclusion non vérifiée','Merged, inclusion unverified')}</span>}
        {note && <span className={`delivery-autofix grade-${note.grade ?? 'unknown'}`} title={gradeTitle}>Autofix {t('risque','risk')} {note.grade ?? '?'}{note.binding!=='matched' && <span aria-label={t('Note non liée au commit actuel','Grade not bound to the current commit')}> · {note.binding==='older'?t('ancienne','older'):'?'}</span>}</span>}
      </div>
    </div>
    <div className="delivery-work-progress"><span className="delivery-stage-label">{stale && item.number?t('Dernier état : ','Last known: '):''}{stage}</span><div className="delivery-proof-track" role="img" aria-label={DELIVERY_STAGES.map(step=>`${t(...names[step])} : ${t(...proofNames[item.proofs[step]])}`).join(', ')}>{DELIVERY_STAGES.map(step=><span key={step} className={`delivery-proof ${item.proofs[step]}`} title={`${t(...names[step])} : ${t(...proofNames[item.proofs[step]])}`} aria-hidden="true">{item.proofs[step]==='confirmed'?<IconCheck width={9} height={9}/>:item.proofs[step]==='blocked'?'!':item.proofs[step]==='unknown'?'?':''}</span>)}</div></div>
    <div className="delivery-work-actions">{item.conversationId && <button type="button" title={t('Ouvrir le fil Apex','Open Apex conversation')} onClick={()=>void select(item.conversationId!)}>↩</button>}{item.local && <button type="button" title={t('Afficher le worktree dans le Finder','Show worktree in Finder')} aria-label={t('Afficher le worktree dans le Finder','Show worktree in Finder')} onClick={()=>void api.reveal(item.local!.path).catch(error=>toast(error.message))}><IconFolder width={12} height={12}/></button>}{item.url && <button type="button" title={t('Ouvrir la PR sur GitHub','Open PR on GitHub')} aria-label={`${t('Ouvrir la PR','Open PR')} #${item.number}`} onClick={()=>void api.openExternal(item.url!)}>↗</button>}</div>
  </li>
}

export function DeliveryBar({showAutofix=CORE_CONFIG.showDeliveryAutofix}:{showAutofix?:boolean}={}) {
  const enabled=useApp(state=>isModuleEnabled(state.prefs,'delivery'))
  return enabled?<EnabledDeliveryBar showAutofix={showAutofix}/>:null
}

function EnabledDeliveryBar({showAutofix}:{showAutofix:boolean}) {
  const {t,language}=useI18n(),activeCwd=useApp(state=>state.activeId?sessionById(state.sessions,state.activeId)?.cwd:undefined)
  const [open,setOpen]=useState(false),[mine,setMine]=useState(()=>saved('mine','0')==='1')
  const [repositories,setRepositories]=useState<DeliveryRepository[]>([]),[repositoryId,setRepositoryId]=useState(()=>saved('repository',''))
  const [snapshot,setSnapshot]=useState<DeliverySnapshot|null>(null),[loading,setLoading]=useState(false),[discovering,setDiscovering]=useState(false),[error,setError]=useState(''),[loaded,setLoaded]=useState(false)
  const [filter,setFilter]=useState<DeliveryStage|'all'>('all'),[query,setQuery]=useState('')
  const id=useId(),toggle=useRef<HTMLButtonElement>(null),request=useRef(0),reading=useRef(false),currentRepository=useRef(repositoryId)
  currentRepository.current=repositoryId
  const read=useCallback(async(repo:string,force=false)=>{
    if(reading.current || !repo)return
    reading.current=true;const revision=++request.current;setLoading(true);setError('')
    try {const next=await api.deliverySnapshot(repo,force);if(revision===request.current && currentRepository.current===repo)setSnapshot(next)}
    catch(error){if(revision===request.current){setError((error as Error).message);setSnapshot(previous=>previous?.repository.id===repo?{...previous,stale:true}:null)}}
    finally{if(revision===request.current){reading.current=false;setLoading(false)}}
  },[])
  useEffect(()=>{
    if(!open || loaded)return
    let disposed=false;setDiscovering(true);setError('')
    void api.deliveryRepositories(true).then(result=>{
      if(disposed)return
      setRepositories(result.repos);setLoaded(true);setDiscovering(false)
      const cwd=activeCwd
      const preferred=result.repos.find(repo=>repo.id===repositoryId) ?? result.repos.find(repo=>cwd && repo.roots.some(root=>cwd===root || cwd.startsWith(root+'/'))) ?? result.repos[0]
      if(preferred)setRepositoryId(preferred.id)
    }).catch(error=>{if(!disposed){setError(error.message);setDiscovering(false)}})
    return()=>{disposed=true}
  },[open,loaded])
  useEffect(()=>{
    request.current++;reading.current=false;setLoading(false);setSnapshot(null);setFilter('all');setQuery('')
    if(repositoryId)remember('repository',repositoryId)
    if(open && repositoryId)void read(repositoryId)
  },[repositoryId])
  useEffect(()=>{
    if(!open || !repositoryId)return
    void read(repositoryId)
    const refresh=()=>{if(!document.hidden)void read(repositoryId)}
    const timer=window.setInterval(refresh,60000);window.addEventListener('focus',refresh)
    return()=>{window.clearInterval(timer);window.removeEventListener('focus',refresh)}
  },[open,repositoryId,read])
  useEffect(()=>()=>{request.current++},[])
  const counts=useMemo(()=>deliveryCounts(snapshot?.items ?? [],mine),[snapshot,mine])
  const items=useMemo(()=>snapshot?.items.filter(item=>(!mine || item.mine) && (filter==='all' || item.stage===filter) && (!query || `${item.title} ${item.branch} ${item.author} ${item.assignees.join(' ')} ${item.number ?? ''}`.toLowerCase().includes(query.toLowerCase()))) ?? [],[snapshot,mine,filter,query])
  const inProgress=counts.local+counts.pr+counts.validated+counts.dev+counts.staging
  const stale=!!snapshot && (snapshot.stale || Date.now()-(snapshot.remoteCheckedAt ?? snapshot.checkedAt)>120000)
  const repo=repositories.find(repo=>repo.id===repositoryId)
  return <section className="delivery-bar" data-open={open} data-stale={stale || undefined} aria-label={t('Suivi des livraisons','Delivery overview')} onKeyDown={event=>{if(event.key==='Escape' && open){event.stopPropagation();setOpen(false);toggle.current?.focus()}}}>
    <div className="delivery-heading drag">
      <button ref={toggle} type="button" className="delivery-toggle no-drag" aria-expanded={open} aria-controls={open?id:undefined} onClick={()=>setOpen(value=>!value)}><span className="delivery-mark" aria-hidden="true"><span/><span/><span/></span><strong>{t('Livraisons','Delivery')}</strong>{repo && <span className="delivery-repository-name">{repo.name}</span>}</button>
      <span className="delivery-drag-space drag" aria-hidden="true"/>
      {snapshot && <span className="delivery-collapsed-summary">{snapshot.remoteUnavailable?<>{counts.local} {t('locaux','local')}<span>·</span>{t('GitHub non vérifié','GitHub unverified')}</>:<>{stale && <span>{t('Dernier état','Last known')}</span>}{inProgress} {t('en parcours','in progress')}<span>·</span>{counts.production} {t('en prod','in production')}</>}{stale && <IconClock width={12} height={12} aria-label={t('Dernier état connu','Last known status')}/>}</span>}
      <button type="button" className="delivery-fold-button no-drag" aria-label={open?t('Replier Delivery','Collapse Delivery'):t('Déplier Delivery','Expand Delivery')} aria-expanded={open} aria-controls={open?id:undefined} onClick={()=>setOpen(value=>!value)}><IconChevronDown className="delivery-chevron" width={12} height={12}/></button>
      <label className="delivery-mine toggle-row no-drag"><span className="toggle-row-text">{t('Mon travail','My work')}</span><input type="checkbox" role="switch" className="switch-input switch-sm" checked={mine} onChange={event=>{setMine(event.target.checked);remember('mine',event.target.checked?'1':'0')}}/></label>
    </div>
    {open && <div id={id} className="delivery-panel">
      <div className="delivery-toolbar"><label className="delivery-accessible-label" htmlFor={`${id}-repo`}>{t('Dépôt','Repository')}</label><select id={`${id}-repo`} className="field delivery-repository" value={repositoryId} onChange={event=>setRepositoryId(event.target.value)}>{!repositories.length && <option value="">{t('Dépôts GitHub','GitHub repositories')}</option>}{repositories.map(repository=><option key={repository.id} value={repository.id}>{repository.id}</option>)}</select><label className="delivery-search"><IconSearch width={13} height={13}/><input aria-label={t('Trouver un changement','Find a change')} placeholder={t('Trouver un changement…','Find a change…')} value={query} onChange={event=>setQuery(event.target.value)}/></label><button type="button" className="btn small" disabled={loading || discovering || !repositoryId} onClick={()=>{setLoaded(false);void read(repositoryId,true)}}>{loading || discovering?t('Lecture…','Reading…'):t('Actualiser','Refresh')}</button></div>
      {error && <div className="delivery-notice" role="alert">{error}<button type="button" className="btn small" onClick={()=>{setLoaded(false);if(repositoryId)void read(repositoryId,true)}}>{t('Réessayer','Retry')}</button></div>}
      {(loading || discovering) && !snapshot && <div className="delivery-loading" role="status"><span className="spinner small"/>{t('Lecture des worktrees, PR et déploiements…','Reading worktrees, PRs and deployments…')}</div>}
      {loaded && !repositories.length && !loading && !discovering && <p className="delivery-empty">{t('Aucun dépôt GitHub repéré dans les dossiers de tes conversations ou projets.','No GitHub repository found in your conversation or project folders.')}</p>}
      {snapshot && <>
        <div className="delivery-environments" aria-label={t('État du dépôt, toute l’équipe','Repository status, whole team')}><EnvironmentStatus label="Staging" value={snapshot.environments.staging} stale={stale}/><EnvironmentStatus label={t('Production','Production')} value={snapshot.environments.production} stale={stale}/></div>
        <nav className="delivery-stages" aria-label={t('Filtrer par dernière étape vérifiée','Filter by last verified step')}>{DELIVERY_STAGES.map((step,index)=><button type="button" key={step} data-stage={step} disabled={snapshot.remoteUnavailable && step!=='local'} aria-pressed={filter===step} className={filter===step?'selected':''} onClick={()=>setFilter(value=>value===step?'all':step)}><span className="delivery-step-index">{index+1}</span><span className="delivery-step-name">{t(...names[step])}</span><strong>{snapshot.remoteUnavailable && step!=='local'?'?':counts[step]}</strong></button>)}</nav>
        <div className="delivery-list-heading"><span>{filter==='all'?t('Tout le parcours','Whole pipeline'):t(...names[filter])} <small>· {items.length}</small></span>{filter!=='all' && <button type="button" onClick={()=>setFilter('all')}>{t('Tout afficher','Show all')}</button>}<span className="spacer"/>{snapshot.viewer && <small title={t('Le filtre inclut tes PR, celles qui te sont assignées, les origines Apex et les modifications locales de ce Mac.','The filter includes your PRs, assigned PRs, Apex origins and local changes on this Mac.')}>GitHub · {snapshot.viewer}</small>}</div>
        <ol className="delivery-work-list" data-stale={stale}>{items.map(item=><WorkRow key={item.id} item={item} stale={stale} showAutofix={showAutofix}/>)}</ol>
        {!items.length && <p className="delivery-empty">{t('Aucun changement dans cette sélection.','No changes in this selection.')}</p>}
        <footer className="delivery-footer"><span>{stale?t('Dernier état GitHub connu','GitHub last known state'):t('Dernière lecture','Last read')} · {new Date(snapshot.remoteCheckedAt ?? snapshot.checkedAt).toLocaleTimeString(language==='en'?'en-GB':'fr-FR')}</span><span>{t('Lecture seule','Read only')}</span>{snapshot.partial && <span>{t('Vue bornée, historique récent','Bounded view, recent history')}</span>}</footer>
        {snapshot.warnings.map(warning=><p className="delivery-notice" key={warning}>{warning}</p>)}
      </>}
    </div>}
  </section>
}
