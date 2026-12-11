import {useEffect,useState} from 'react'
import type {ApexProject,ProjectContextView,ProjectInput} from '../../../shared/projects'
import {api,newProjectConversation,openProjects,select,toast,useApp} from '../store'
import {useI18n} from '../i18n'
import {IconPlus} from './icons'
import './projects.css'

function ProjectForm({project,onCreated}:{project?:ApexProject;onCreated?:(id:string)=>void}) {
  const {t}=useI18n(),lastCwd=useApp(s=>s.prefs.lastCwd)
  const [input,setInput]=useState<ProjectInput>({name:project?.name ?? '',context:project?.context ?? '',cwd:project?.cwd ?? lastCwd})
  const [revision,setRevision]=useState(project?.revision ?? 0),[busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false)
  const field=(patch:Partial<ProjectInput>)=>{setInput(input=>({...input,...patch}));setSaved(false)}
  return <form className="project-form" onSubmit={event=>{
    event.preventDefault();if(busy)return
    setBusy(true);setError('');setSaved(false)
    void (project?api.updateProject(project.id,input,revision):api.createProject(input)).then(next=>{
      setRevision(next.revision);setInput({name:next.name,context:next.context,cwd:next.cwd});setSaved(true);onCreated?.(next.id)
    }).catch(error=>setError(error.message)).finally(()=>setBusy(false))
  }}>
    <label>{t('Nom du projet','Project name')}<input className="field" required maxLength={100} value={input.name} placeholder={t('Refonte du site','Website Redesign')} onChange={event=>field({name:event.target.value})}/></label>
    <label>{t('Notes et instructions communes','Shared notes and instructions')}<textarea className="field" rows={10} maxLength={16000} value={input.context} onChange={event=>field({context:event.target.value})} placeholder={t('Objectif, décisions à conserver, liens utiles, contraintes…','Goal, decisions to retain, useful links, constraints…')}/></label>
    <p className="small muted">{t('Ces notes et les derniers échanges terminés des conversations du projet sont transmis à chaque nouveau message. Les historiques complets et pièces jointes ne sont pas fusionnés.','These notes and recent completed exchanges from project conversations are included with each new message. Full histories and attachments are not merged.')}</p>
    <div className="project-folder"><span className="small muted">{t('Dossier de travail par défaut','Default working folder')}<br/><code>{input.cwd ?? t('À choisir dans la conversation','Choose in the conversation')}</code></span><button type="button" className="btn" onClick={()=>void api.pickFolder().then(cwd=>{if(cwd)field({cwd})}).catch(error=>setError(error.message))}>{t('Choisir','Choose')}</button></div>
    {error && <p role="alert" className="notice error">{error}</p>}
    <div className="project-form-actions"><button type="submit" className="btn primary" disabled={busy || !input.name.trim()}>{busy?t('Enregistrement…','Saving…'):project?t('Enregistrer le contexte','Save context'):t('Créer le projet','Create project')}</button>
      {project && project.revision!==revision && <button type="button" className="btn" onClick={()=>{setInput({name:project.name,context:project.context,cwd:project.cwd});setRevision(project.revision);setError('')}}>{t('Recharger la version enregistrée','Reload saved version')}</button>}
      {saved && <span role="status" className="small muted">{t('Enregistré','Saved')}</span>}
    </div>
  </form>
}

function ProjectDetail({project}:{project:ApexProject}) {
  const {t,language}=useI18n(),sessions=useApp(s=>s.sessions)
  const [tab,setTab]=useState<'conversations'|'context'>('conversations'),[candidate,setCandidate]=useState(''),[query,setQuery]=useState(''),[removing,setRemoving]=useState(false)
  const [context,setContext]=useState<ProjectContextView|null>(null),[error,setError]=useState('')
  const members=sessions.filter(session=>session.projectId===project.id)
  const choices=sessions.filter(session=>session.projectId!==project.id && session.title.toLowerCase().includes(query.toLowerCase())).slice(0,100)
  useEffect(()=>{
    let current=true
    void api.projectContext(project.id).then(value=>{if(current){setContext(value);setError('')}}).catch(error=>{if(current)setError(error.message)})
    return()=>{current=false}
  },[project])
  return <>
    <header className="projects-header"><div><p className="small muted">{t('Projets','Projects')}</p><h1>{project.name}</h1></div><button type="button" className="btn primary" onClick={()=>newProjectConversation(project.id)}><IconPlus width={14} height={14}/>{t('Nouvelle conversation','New conversation')}</button></header>
    <div className="provider-tabs" aria-label={t('Vues du projet','Project views')}><button type="button" aria-pressed={tab==='conversations'} onClick={()=>setTab('conversations')}>{t('Conversations','Conversations')}</button><button type="button" aria-pressed={tab==='context'} onClick={()=>setTab('context')}>{t('Contexte partagé','Shared context')}</button></div>
    {tab==='conversations'?<>
      <p className="muted">{t('Chaque fil garde son historique. Les conversations de ce projet reçoivent les notes communes et les échanges récents des autres fils.','Each thread keeps its history. Project conversations receive shared notes and recent exchanges from the other threads.')}</p>
      {!members.length?<div className="project-empty"><h2>{t('Commence ton premier fil','Start your first thread')}</h2><p className="muted">{t('Par exemple : recherche Refonte du site, maquettes, puis Lancement T3.','For example: Website Redesign research, prototypes, then Q3 Launch.')}</p><button type="button" className="btn" onClick={()=>newProjectConversation(project.id)}>{t('Nouvelle conversation','New conversation')}</button></div>:<ul className="project-conversations">{members.map(session=><li key={session.id}><button type="button" onClick={()=>void select(session.id)}><span>{session.title}</span><small className="muted">{session.archived?t('Archivée','Archived'):new Intl.DateTimeFormat(language==='en'?'en-GB':'fr-FR',{dateStyle:'medium'}).format(session.lastActivityAt)}</small></button></li>)}</ul>}
      <details className="project-add-existing"><summary>{t('Ajouter une conversation existante','Add an existing conversation')}</summary><input className="field" type="search" aria-label={t('Rechercher une conversation','Search conversations')} placeholder={t('Rechercher','Search')} value={query} onChange={event=>setQuery(event.target.value)}/><div className="project-folder"><select className="field" aria-label={t('Conversation à ajouter','Conversation to add')} value={candidate} onChange={event=>setCandidate(event.target.value)}><option value="">{t('Choisir une conversation','Choose a conversation')}</option>{choices.map(session=><option key={session.id} value={session.id}>{session.title}</option>)}</select><button type="button" className="btn" disabled={!candidate} onClick={()=>void api.attachProject(candidate,project.id).then(()=>setCandidate('')).catch(error=>toast(error.message))}>{t('Ajouter','Add')}</button></div></details>
    </>:<>
      <ProjectForm project={project}/>
      <section className="project-memory"><h2>{t('Contexte repris des conversations','Context from conversations')}</h2><p className="small muted">{t('Jusqu’à 3 échanges terminés par fil, avec des extraits de 8 fils récents au maximum. Les décisions importantes peuvent être conservées dans les notes ci-dessus.','Up to 3 completed exchanges per thread, with excerpts from at most 8 recent threads. Important decisions can be retained in the notes above.')}</p>
        {error && <p role="alert">{error}</p>}
        {context?.sources.length?<ul>{context.sources.map(source=><li key={source.id}><button type="button" onClick={()=>void select(source.id)}>{source.title} ↗</button></li>)}</ul>:<p className="small muted">{t('Le contexte des conversations apparaîtra après une réponse terminée ou l’ajout d’un fil existant.','Conversation context appears after a completed response or adding an existing thread.')}</p>}
        {context && <details><summary>{t('Voir le contexte disponible','View available context')}</summary><pre>{context.text}</pre></details>}
      </section>
      <div className="project-remove" data-jarvis="never"><button type="button" className="btn" onClick={()=>setRemoving(!removing)}>{t('Retirer ce projet','Remove this project')}</button>{removing && <><span className="small muted">{t('Les conversations seront conservées, sans contexte partagé.','Conversations will be retained, without shared context.')}</span><button type="button" className="btn danger" onClick={()=>void api.removeProject(project.id).then(()=>openProjects(null)).catch(error=>toast(error.message))}>{t('Confirmer le retrait','Confirm removal')}</button></>}</div>
    </>}
  </>
}

export function ProjectsPage() {
  const {t}=useI18n(),projects=useApp(s=>s.projects),id=useApp(s=>s.activeProjectId)
  const project=projects.find(project=>project.id===id)
  return <div className="projects-page"><div className="projects-traffic drag"/><div className="projects-content">{project?<ProjectDetail key={project.id} project={project}/>:<><header className="projects-header"><div><p className="small muted">{t('Projets','Projects')}</p><h1>{t('Un contexte commun, plusieurs fils','One shared context, several threads')}</h1></div></header><p className="muted">{t('Crée un espace comme Refonte du site ou Lancement T3, puis ouvre les conversations de recherche, d’essai et de suivi à l’intérieur.','Create a space such as Website Redesign or Q3 Launch, then open research, trial and follow-up conversations inside it.')}</p><ProjectForm onCreated={id=>openProjects(id)}/></>}</div></div>
}

export function ProjectMembership({sessionId,projectId}:{sessionId:string;projectId?:string}) {
  const {t}=useI18n(),projects=useApp(s=>s.projects)
  if(!projects.length)return null
  return <label className="project-membership no-drag"><span>{t('Projet','Project')}</span><select aria-label={t('Projet de cette conversation','Conversation project')} value={projectId ?? ''} onChange={event=>void api.attachProject(sessionId,event.target.value || null).catch(error=>toast(error.message))}><option value="">{t('Aucun','None')}</option>{projects.map(project=><option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
}
