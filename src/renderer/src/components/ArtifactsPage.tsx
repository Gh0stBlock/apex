import {useEffect,useRef,useState} from 'react'
import {ARTIFACTS_SESSION_ID,officialArtifactUrl,type ArtifactNavigation} from '../../../shared/artifacts'
import {api,toast,useApp} from '../store'
import {useI18n} from '../i18n'
import {BrowserPane} from './BrowserPane'
import {IconCopy,IconDocument,IconPlus,IconX} from './icons'
import './artifacts.css'

export function ArtifactsPage() {
  const {t}=useI18n()
  const browser=useApp(state=>state.browsers[ARTIFACTS_SESSION_ID])
  const current=browser?.tabs.find(tab=>tab.id===browser.activeTabId)
  const [link,setLink]=useState('')
  const [composing,setComposing]=useState(false)
  const [brief,setBrief]=useState(()=>sessionStorage.getItem('artifact-brief') ?? '')
  const [busy,setBusy]=useState(false)
  const [copied,setCopied]=useState(false)
  const submitting=useRef(false)
  useEffect(()=>{sessionStorage.setItem('artifact-brief',brief)},[brief])
  useEffect(()=>{
    let disposed=false
    void api.browserState(ARTIFACTS_SESSION_ID).then(state=>{if(!disposed && !state.tabs.length) return api.navigateArtifacts({target:'code'})}).catch(error=>{if(!disposed)toast(error.message)})
    return ()=>{disposed=true}
  },[])
  const navigate=async(input:ArtifactNavigation)=>{
    try {await api.navigateArtifacts(input)} catch(error) {toast((error as Error).message)}
  }
  const create=async()=>{
    if(submitting.current || !brief.trim()) return
    submitting.current=true;setBusy(true)
    try {await api.handoffArtifact(brief);setCopied(true)} catch(error) {toast((error as Error).message)}
    finally {submitting.current=false;setBusy(false)}
  }
  return <section className="artifacts-page">
    <header className="artifacts-header drag"><span className="artifacts-traffic-space"/><IconDocument aria-hidden="true"/><h1>Artifacts</h1><span className="artifacts-account">{t('Session Claude web','Claude web session')}</span><span className="spacer"/>
      <button type="button" className="btn small no-drag" aria-expanded={composing} aria-controls="artifact-compose" onClick={()=>setComposing(value=>!value)}><IconPlus width={14} height={14} aria-hidden="true"/>{t('Créer un artifact','Create an artifact')}</button>
      <button type="button" className="icon-button no-drag" aria-label={t('Fermer l’espace Artifacts','Close Artifacts workspace')} onClick={()=>void api.closeWindow()}><IconX/></button>
    </header>
    <div className="artifacts-toolbar">
      <button type="button" className="btn small" disabled={busy} onClick={()=>void navigate({target:'code'})}>{t('Artifacts Code','Code artifacts')}</button>
      <button type="button" className="btn small" disabled={busy} onClick={()=>void navigate({target:'all'})}>{t('Tous mes artifacts','All my artifacts')}</button>
      <form className="artifact-link-form" onSubmit={event=>{event.preventDefault();void navigate({target:'artifact',url:link})}}><input type="url" value={link} onChange={event=>setLink(event.target.value)} placeholder={t('Ouvrir un lien d’artifact Claude…','Open a Claude artifact link…')} aria-label={t('Lien d’artifact Claude','Claude artifact link')}/><button type="submit" className="btn small" disabled={busy || !officialArtifactUrl(link)}>{t('Ouvrir','Open')}</button></form>
      <button type="button" className="btn small" disabled={busy || !officialArtifactUrl(current?.url)} title={t('Copier le lien de l’artifact ouvert. Ses droits restent ceux définis dans Claude.','Copy the open artifact link. Its permissions remain those set in Claude.')} onClick={()=>void api.copyArtifactLink().then(()=>toast(t('Lien de l’artifact copié.','Artifact link copied.'),'info')).catch(error=>toast(error.message))}><IconCopy width={13} height={13} aria-hidden="true"/>{t('Copier le lien','Copy link')}</button>
    </div>
    <details className="artifacts-sharing"><summary>{t('Partager, rendre public ou retirer l’accès','Share, make public or remove access')}</summary><div>
      <p>{t('Ouvre l’artifact, puis utilise Partager / Share dans la page Claude pour choisir qui peut le consulter. Pour un accès large, sélectionne Toute personne avec le lien ou Public, si cette option est proposée.','Open the artifact, then use Share in the Claude page to choose who can view it. For broad access, select Anyone with the link or Public if offered.')}</p>
      <p>{t('Pour retirer l’accès, utilise le même menu et reviens à Moi uniquement / Only you, Only people invited ou Unpublish selon le type d’artifact.','To remove access, use the same menu and choose Only you, Only people invited or Unpublish, depending on the artifact type.')}</p>
      <p className="muted">{t('Les options dépendent du type d’artifact et du compte. Sur Team/Enterprise, le partage externe peut nécessiter l’autorisation d’un Owner. Les droits affichés par Claude font foi.','Options depend on the artifact type and account. Team/Enterprise external sharing may require an Owner to enable it. The permissions shown by Claude are authoritative.')}</p>
    </div></details>
    {composing && <form id="artifact-compose" className="artifact-compose" onSubmit={event=>{event.preventDefault();void create()}}>
      <label htmlFor="artifact-brief">{t('Décris ce que tu veux créer dans Claude','Describe what you want to create in Claude')}</label>
      <textarea id="artifact-brief" value={brief} maxLength={20000} rows={3} disabled={busy} onChange={event=>{setBrief(event.target.value);setCopied(false)}} placeholder={t('Une page interactive, un document, une présentation…','An interactive page, document or presentation…')}/>
      <div className="artifact-compose-actions"><span role="status">{copied?t('Brief copié. Colle-le avec ⌘V dans Claude, puis envoie-le pour créer ton artifact.','Brief copied. Paste it with ⌘V in Claude, then send it to create your artifact.'):t('Le brief sera copié, puis une nouvelle conversation Claude web sera ouverte ici.','The brief will be copied, then a new Claude web conversation will open here.')}</span><button type="submit" className="btn primary" disabled={busy || !brief.trim()}><IconCopy width={14} height={14} aria-hidden="true"/>{t(busy?'Ouverture…':'Copier et ouvrir Claude',busy?'Opening…':'Copy and open Claude')}</button></div>
    </form>}
    <p className="artifacts-session-note">{t('L’espace utilise le compte connecté sur claude.ai dans ce navigateur, indépendamment du compte CLI choisi dans les conversations. Connecte-toi ici si nécessaire.','This workspace uses the account signed in to claude.ai in this browser, independently of the CLI account selected in conversations. Sign in here if needed.')}</p>
    <div className="artifacts-browser"><BrowserPane sessionId={ARTIFACTS_SESSION_ID} fullWidth/></div>
  </section>
}
