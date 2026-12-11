import { createContext, useContext } from 'react'
import type { CodeTarget } from '../../../shared/codeReader'
import { useI18n } from '../i18n'
import { closeCode, openCode, useApp } from '../store'
import './code-reader.css'

export const CodeSessionContext = createContext<string | null>(null)

function CodeIcon() {
  return <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <path d="M5 4 1.5 8 5 12m6-8 3.5 4-3.5 4M9.5 2.5l-3 11" />
  </svg>
}

export function CodeToggle({sessionId}: {sessionId: string}) {
  const open = useApp(s => !!s.codeTarget)
  const {t} = useI18n()
  return <button type="button" className={'btn small code-toggle' + (open ? ' selected' : '')} aria-pressed={open}
    aria-label={t('Explorer le code de cette conversation', 'Browse code in this conversation')}
    title={t('Explorer le code de cette conversation', 'Browse code in this conversation')}
    onClick={() => open ? closeCode() : openCode(sessionId, {kind: 'path', path: ''})}><CodeIcon /><span className="header-toggle-label">Code</span></button>
}

export function ReadCodeButton({target}: {target: () => CodeTarget}) {
  const sessionId = useContext(CodeSessionContext)
  const {t} = useI18n()
  if (!sessionId) return null
  const label = t('Lire dans le panneau Code', 'Open in code panel')
  return <button type="button" className="read-code" title={label} aria-label={label}
    onClick={() => openCode(sessionId, target())}><CodeIcon /></button>
}
