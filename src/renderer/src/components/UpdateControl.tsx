import {useEffect,useRef,useState} from 'react'
import {api,toast,useApp} from '../store'
import {useI18n} from '../i18n'
import {saveComposerDrafts} from '../composerDrafts'
import {UPDATE_PHASE_LABELS} from '../../../shared/updates'

export function UpdateControl() {
  const {t}=useI18n(),view=useApp(state=>state.updates)
  const [pending,setPending]=useState(false)
  const applying=useRef(false)
  const channelDisabled=view?.channel===false
  useEffect(()=>{
    if(channelDisabled) return
    let lastFocus=0
    const check=()=>{if(!document.hidden) void api.checkUpdates().catch(()=>undefined)}
    const onFocus=()=>{
      const now=Date.now()
      if(now-lastFocus<60_000) return
      lastFocus=now
      check()
    }
    const timer=window.setInterval(check,60_000)
    window.addEventListener('focus',onFocus)
    document.addEventListener('visibilitychange',onFocus)
    return ()=>{window.clearInterval(timer);window.removeEventListener('focus',onFocus);document.removeEventListener('visibilitychange',onFocus)}
  },[channelDisabled])
  if(!view) return null
  const update=async()=>{
    if(applying.current || view.installing || !view.availableVersion) return
    applying.current=true;setPending(true)
    try {
      saveComposerDrafts()
      await api.installUpdate(view.availableVersion)
    } catch(error) {toast((error as Error).message)} finally {applying.current=false;setPending(false)}
  }
  const notes=[t(`Version ouverte : ${view.currentVersion}`,`Running version: ${view.currentVersion}`),...(view.availableVersion?[t(`Version disponible : ${view.availableVersion}`,`Available version: ${view.availableVersion}`)]:[]),...view.notes,...(view.error?[view.error]:[])].join('\n')
  return <div className="update-control" title={notes}>
    <div className="app-version"><span className="app-version-number">Apex <strong>{view.currentVersion}</strong></span>{(view.channel!==false || view.error || view.availableVersion) && <span className="app-version-status" role="status">{view.error?t('À vérifier','Check needed'):view.availableVersion?t('Nouvelle version','New version'):t('À jour','Up to date')}</span>}</div>
    {!!view.availableVersion && <button type="button" className="upgrade-button" data-jarvis="never" data-update-ready={true} disabled={!!pending || view.installing || !view.canInstall} aria-busy={!!pending || view.installing} aria-label={`Update ${view.currentVersion} → ${view.availableVersion}`} aria-description={notes} onClick={()=>void update()}>
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 2v8M5 7l3 3 3-3M3 11v3h10v-3"/></svg>
      <span>{view.installing && view.phase?t(...UPDATE_PHASE_LABELS[view.phase]):pending || view.installing?t('Préparation…','Preparing…'):'Update'}</span>
      {view.availableVersion && !pending && !view.installing && <span className="update-target">{view.availableVersion}</span>}
    </button>}
  </div>
}
