import { lazy, Suspense, useEffect, useState } from 'react'
import { REVEAL_MAIN_CONVERSATION } from '../../shared/conversationLinks'
import { isDesignPreset } from '../../shared/design'
import { isModuleEnabled } from '../../shared/modules'
import { AccountsPanel } from './components/AccountsPanel'
import { ActivityPanel } from './components/ActivityPanel'
import { ArtifactsPage } from './components/ArtifactsPage'
import { BrowserPane } from './components/BrowserPane'
import { Conversation } from './components/Conversation'
import { OPEN_CONVERSATION_FIND } from './components/ConversationFind'
import { DeliveryBar, DesignPage, DesignPalette, JarvisBar, preloadEnabledModules } from './components/lazyModules'
import { NewSession } from './components/NewSession'
import { ProjectsPage } from './components/ProjectsPage'
import { RecurrencesPanel } from './components/RecurrencesPanel'
import { SetupWizard } from './components/SetupWizard'
import { Sidebar } from './components/Sidebar'
import { VaultRequestDialog } from './components/VaultRequestDialog'
import { errorText } from './components/ui'
import { api, boot, getState, newSession, openAccounts, openDesignPalette, select, toast as showToast, useApp } from './store'
import { sessionById } from './sessionIndex'
import './components/delivery.css'
import './components/design.css'
import './components/jarvis.css'

const CodePane = lazy(() => import('./components/CodePane').then(m => ({ default: m.CodePane })))

function focusSidebarSearch(e: KeyboardEvent): void {
  const search = document.getElementById('sidebar-search')
  if (search instanceof HTMLInputElement) { e.preventDefault(); search.focus(); search.select() }
}

export function App() {
  const params = new URLSearchParams(window.location.search)
  const detachedId = params.get('conversation'), requestedDesign = params.get('design')
  const designPreset = isDesignPreset(requestedDesign) ? requestedDesign : null
  const artifactWorkspace = params.get('artifacts') === '1'
  const showMainChrome = !detachedId && !designPreset && !artifactWorkspace
  // Jarvis: the button in every window, commands in the main window only. Its code loads once the module is on.
  const jarvisWindow = !designPreset && !artifactWorkspace

  const booted = useApp(s => s.booted), bootError = useApp(s => s.bootError), activeId = useApp(s => s.activeId)
  const accountsOpen = useApp(s => s.accountsOpen), setupOpen = useApp(s => s.setupOpen), activityOpen = useApp(s => s.activityOpen)
  const designPaletteOpen = useApp(s => s.designPaletteOpen), toast = useApp(s => s.toast), codeTarget = useApp(s => s.codeTarget)
  const cwd = useApp(s => s.codeTarget && s.activeId ? sessionById(s.sessions, s.activeId)?.cwd : undefined)
  const browserOpen = useApp(s => s.browserOpen), language = useApp(s => s.prefs.language ?? 'fr')
  const jarvisEnabled = useApp(s => isModuleEnabled(s.prefs, 'jarvis')), deliveryEnabled = useApp(s => isModuleEnabled(s.prefs, 'delivery'))
  const projectHome = useApp(s => s.workspace === 'projects' && s.projectHome)
  const [recurrencesOpen, setRecurrencesOpen] = useState(false), [modulesReady, setModulesReady] = useState(false)
  const startJarvis = () => import('./jarvis').then(j => j.startJarvis(!detachedId)).catch(err => console.error(err))

  useEffect(() => {
    void boot().then(() => { if (detachedId) void select(detachedId) })
    // The splash stays until enabled modules have their code, so none of them pops in after the first frame.
    void boot().then(() => {
      const prefs = getState().prefs
      return Promise.all([preloadEnabledModules(prefs, !!designPreset), jarvisWindow && isModuleEnabled(prefs, 'jarvis') && startJarvis()])
    }).finally(() => setModulesReady(true))
  }, [])
  useEffect(() => { if (jarvisEnabled && jarvisWindow) void startJarvis() }, [jarvisEnabled])
  useEffect(() => {
    const closeRecurrences = () => setRecurrencesOpen(false)
    window.addEventListener(REVEAL_MAIN_CONVERSATION, closeRecurrences)
    return () => window.removeEventListener(REVEAL_MAIN_CONVERSATION, closeRecurrences)
  }, [])
  useEffect(() => { document.documentElement.lang = language; document.title = artifactWorkspace ? 'Apex · Artifacts' : designPreset ? 'Apex · Design' : 'Apex' }, [language])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.defaultPrevented || document.querySelector('.apex-chats[data-state="open"], .gh-bridge-popover[data-state="open"], dialog[open]')) return
      if (artifactWorkspace && e.key !== ',') return
      if (e.shiftKey && e.key.toLowerCase() === 'd') { if (isModuleEnabled(getState().prefs, 'design')) { e.preventDefault(); openDesignPalette(true) } return }
      if ((e.key === 'Backspace' || e.key === 'Delete') && !e.altKey && !e.ctrlKey && !e.shiftKey) {
        const id = getState().activeId
        if (!id || e.repeat || document.querySelector('dialog[open], .modal-backdrop')) return
        const editor = e.target instanceof Element ? e.target.closest('input, textarea, [contenteditable="true"]') : null
        if (editor && !(editor instanceof HTMLTextAreaElement && editor.closest('.composer') && !editor.value)) return
        e.preventDefault()
        void api.removeSession(id, { confirm: false }).catch(err => showToast(errorText(err)))
      } else if (e.key === 'n') { e.preventDefault(); if (!detachedId && !designPreset) newSession() }
      else if (e.key === 'f' && !e.shiftKey && !e.altKey && !e.ctrlKey) {
        const findEvent = new CustomEvent(OPEN_CONVERSATION_FIND, { cancelable: true })
        window.dispatchEvent(findEvent)
        if (findEvent.defaultPrevented) { e.preventDefault(); return }
        focusSidebarSearch(e)
      } else if (e.key === 'k') focusSidebarSearch(e)
      else if (e.key === ',') { e.preventDefault(); openAccounts(true) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  if (!booted || !modulesReady) return <div className="splash drag">Apex</div>

  return (
    <div className={`app${detachedId ? ' detached' : ''}${designPreset ? ' design-app' : ''}${artifactWorkspace ? ' artifacts-app' : ''}`}>
      {showMainChrome && <Sidebar onRecurrences={() => setRecurrencesOpen(true)} />}
      <main className="main">
        {bootError && <div className="banner error-banner">{bootError}</div>}
        {showMainChrome && deliveryEnabled && <DeliveryBar />}
        {showMainChrome && jarvisEnabled && <JarvisBar />}
        {artifactWorkspace ? <ArtifactsPage /> : designPreset ? <DesignPage preset={designPreset} /> : (
          <div className="work-area">
            <div className="conversation-side">{projectHome ? <ProjectsPage /> : activeId ? <Conversation key={activeId} sessionId={activeId} /> : <NewSession />}</div>
            {codeTarget && activeId && !projectHome && <Suspense fallback={null}><CodePane key={JSON.stringify([activeId, cwd])} sessionId={activeId} cwd={cwd ?? ''} target={codeTarget} /></Suspense>}
            {browserOpen && !projectHome && <BrowserPane sessionId={activeId ?? 'workspace'} />}
          </div>
        )}
      </main>
      {accountsOpen && <AccountsPanel />}
      {setupOpen && <SetupWizard />}
      {activityOpen && <ActivityPanel />}
      {recurrencesOpen && <RecurrencesPanel close={() => setRecurrencesOpen(false)} />}
      {designPaletteOpen && <DesignPalette />}
      {!designPreset && !artifactWorkspace && <VaultRequestDialog conversationId={detachedId} />}
      {toast && <div className={`toast ${toast.tone}`}>{toast.text}</div>}
    </div>
  )
}
