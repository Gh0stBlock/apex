import { openSetup, pickFolder, useApp } from '../store'
import { shortPath } from '../util'
import { Composer } from './Composer'
import { BrowserToggle } from './BrowserPane'
import { PixelField } from './PixelField'
import { useI18n } from '../i18n'
import { conversationFolderLabel, isCustomFolderId } from '../../../shared/categories'
import {DesignButton,GitHubBridgeButton,JarvisButton} from './lazyModules'
import './design.css'
import {ResumeInterrupted} from './ResumeInterrupted'
import './jarvis.css'
import './github-bridge.css'
import {isModuleEnabled} from '../../../shared/modules'

export function NewSession() {
  const { t } = useI18n()
  const accounts = useApp((s) => s.accounts)
  const cwd = useApp((s) => s.newDraft.cwd)
  const category = useApp((s) => s.newDraft.categoryOverride)
  const folders=useApp(s=>s.prefs.customFolders)
  const designEnabled=useApp(s=>isModuleEnabled(s.prefs,'design'))
  const jarvisEnabled=useApp(s=>isModuleEnabled(s.prefs,'jarvis'))
  const githubBridgeEnabled=useApp(s=>isModuleEnabled(s.prefs,'githubBridge'))
  const projectId=useApp(s=>s.newDraft.projectId),projects=useApp(s=>s.projects)
  const draftError=useApp(s=>s.draftError)
  const signedIn = accounts.filter((a) => a.loggedIn)
  const hasModuleActions = designEnabled || jarvisEnabled || githubBridgeEnabled
  return (
    <div className="new-session-view">
      <PixelField />
      <header className="conv-header drag">
        <span className="spacer" />
        <div className="conv-header-actions no-drag">
          <ResumeInterrupted />
          {hasModuleActions && (
            <div className="conv-header-group">
              {designEnabled && <DesignButton />}
              {jarvisEnabled && <JarvisButton />}
              {githubBridgeEnabled && <GitHubBridgeButton />}
            </div>
          )}
          {hasModuleActions && <span className="conv-header-sep" aria-hidden="true" />}
          <div className="conv-header-group">
            <BrowserToggle />
          </div>
        </div>
      </header>
      <div className="new-center">
        <h2 className="new-title">{t('Nouvelle conversation')}</h2>
        {category && <p className="new-category">{isCustomFolderId(category) ? conversationFolderLabel(category,folders) : t(conversationFolderLabel(category,folders))}</p>}
        {projectId && <p className="new-category">{t('Projet','Project')} : {projects.find(project=>project.id===projectId)?.name} · {t('contexte partagé actif','shared context active')}</p>}
        <p className="new-sub">
          {cwd ? (
            <>
              {t('Dans')} <button type="button" className="mono new-folder-path" title={t('Changer de dossier de travail','Change working folder')} onClick={()=>void pickFolder()}>{shortPath(cwd)}</button>
            </>
          ) : (
            t('Choisis un dossier de travail, un compte et un modèle.')
          )}
        </p>
        {!signedIn.length && (
          <div className="banner">
            <div className="banner-text">
              <strong>{t('Aucun compte connecté')}</strong>
               <div className="muted small">{t('Connecte ton compte depuis la configuration guidée.','Connect your account using guided setup.')}</div>
            </div>
            <div className="banner-actions">
              <button type="button" className="btn primary" onClick={() => openSetup(true)}>
                {t('Connecter mon compte','Connect my account')}
              </button>
            </div>
          </div>
        )}
        <div className="new-composer">
          {draftError && <div className="history-error" role="alert">{draftError}</div>}
          <Composer sessionId={null} />
        </div>
      </div>
    </div>
  )
}
