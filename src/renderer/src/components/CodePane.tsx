import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { parse } from 'sugar-high/core'
import { lang, languages } from 'sugar-high/lang'
import { recentCodeFiles, type CodeResult, type CodeTarget } from '../../../shared/codeReader'
import { useI18n } from '../i18n'
import { api, closeCode, openCode, toast, useApp } from '../store'
import { IconChevron, IconCopy, IconFolder, IconX } from './icons'
import { errorText } from './ui'

const PAGE = 200

function highlightLineMatches(content: string, query: string) {
  const lower = content.toLowerCase(), needle = query.toLowerCase()
  const parts: { text: string; match: boolean }[] = []
  let start = 0
  for (let found = lower.indexOf(needle, start); found >= 0; found = lower.indexOf(needle, start)) {
    if (found > start) parts.push({ text: content.slice(start, found), match: false })
    parts.push({ text: content.slice(found, found + needle.length), match: true })
    start = found + needle.length
  }
  if (!parts.length) return null
  if (start < content.length) parts.push({ text: content.slice(start), match: false })
  return parts.map((p, i) => p.match ? <mark key={i}>{p.text}</mark> : <Fragment key={i}>{p.text}</Fragment>)
}

function SourceText({ text, language, line }: { text: string; language?: string; line?: number }) {
  const { t } = useI18n()
  const lines = useMemo(() => text.replace(/\r\n?/g, '\n').split('\n'), [text])
  const colors = useMemo(() => {
    const id = language && lang(language.replace(/^([cm])([jt]s)$/, '$2'))
    if (!id || id === 'plaintext' || text.length > 64 * 1024 || lines.some(v => v.length > 3000)) return
    try { return parse(lines.join('\n'), languages.find(item => item.id === id)?.config).lines } catch { return undefined }
  }, [language, text, lines])
  const referenced = line === undefined ? undefined : Math.min(lines.length, Math.max(1, line)) - 1
  const [query, setQuery] = useState(''), [matchIndex, setMatchIndex] = useState(0)
  const [browsePage, setBrowsePage] = useState(Math.floor((referenced ?? 0) / PAGE))
  const matches = useMemo(() => {
    const positions: number[] = [], needle = query.toLowerCase()
    if (needle) lines.forEach((content, i) => { if (content.toLowerCase().includes(needle)) positions.push(i) })
    return positions
  }, [lines, query])
  const selected = query ? matches[matchIndex] : referenced
  const page = query && selected !== undefined ? Math.floor(selected / PAGE) : browsePage
  const viewport = useRef<HTMLDivElement>(null), search = useRef<HTMLInputElement>(null)
  const navigate = (dir: number) => setMatchIndex(i => matches.length ? (i + dir + matches.length) % matches.length : 0)

  useEffect(() => {
    const view = viewport.current
    if (!view) return
    view.scrollTop = 0
    view.querySelector('.current-line')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [page, selected, text])

  return (
    <div className="source-text" onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); search.current?.focus(); search.current?.select() } }}>
      <div className="code-tools">
        <input ref={search} type="search" aria-label={t('Rechercher dans le code', 'Find in code')} placeholder={t('Rechercher dans le code', 'Find in code')}
          value={query} onChange={e => { setQuery(e.target.value); setMatchIndex(0) }} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); navigate(e.shiftKey ? -1 : 1) } }} />
        {query && <><small role="status">{matches.length ? matchIndex + 1 : 0}/{matches.length}</small><button disabled={!matches.length} onClick={() => navigate(-1)} aria-label={t('Résultat précédent', 'Previous result')}>↑</button><button disabled={!matches.length} onClick={() => navigate(1)} aria-label={t('Résultat suivant', 'Next result')}>↓</button></>}
      </div>
      <div className="code-lines" ref={viewport} tabIndex={0} aria-label={t('Code source', 'Source code')}>
        <pre>{lines.slice(page * PAGE, (page + 1) * PAGE).map((content, i) => {
          const index = page * PAGE + i, tokens = colors?.[index]
          const highlighted = query ? highlightLineMatches(content, query) : null
          return <span key={index} className={`source-line${index === selected ? ' current-line' : ''}`} data-number={index + 1}><code>{highlighted ?? (tokens?.value === content && tokens.tokens.length > 0 && tokens.tokens.length <= 250 ? tokens.tokens.map((tok, n) => <span className={`syntax-${tok.type}`} key={n}>{tok.value}</span>) : content || '\u200b')}</code>{'\n'}</span>
        })}</pre>
      </div>
      <footer>
        <span>{lines.length} {t(lines.length === 1 ? 'ligne' : 'lignes', lines.length === 1 ? 'line' : 'lines')}</span>
        {lines.length > PAGE && <><button disabled={page === 0} aria-label={t('Lignes précédentes', 'Previous lines')} onClick={() => { setQuery(''); setBrowsePage(page - 1) }}>‹</button><span>{page + 1} / {Math.ceil(lines.length / PAGE)}</span><button disabled={(page + 1) * PAGE >= lines.length} aria-label={t('Lignes suivantes', 'Next lines')} onClick={() => { setQuery(''); setBrowsePage(page + 1) }}>›</button></>}
      </footer>
    </div>
  )
}

function RecentFiles({ sessionId, cwd }: { sessionId: string; cwd: string }) {
  const { t } = useI18n(), items = useApp(s => s.convs[sessionId]?.items)
  const paths = useMemo(() => recentCodeFiles(items ?? [], cwd), [items, cwd])
  if (!paths.length) return null
  return <><h3>{t('Fichiers de la conversation', 'Conversation files')}</h3>{paths.map(path => <button key={path} type="button" onClick={() => openCode(sessionId, { kind: 'path', path })}><span className="file-glyph" aria-hidden="true">〈〉</span><span>{path}</span></button>)}<h3>{t('Dossier de travail', 'Working folder')}</h3></>
}

export function CodePane({ sessionId, cwd, target }: { sessionId: string; cwd: string; target: CodeTarget }) {
  const { t } = useI18n()
  const [request, setRequest] = useState(0)
  const [loaded, setLoaded] = useState<{ path: string; request: number; result: CodeResult }>()
  const path = target.kind === 'path' ? target.path : undefined

  useEffect(() => {
    if (path === undefined) return
    let current = true
    const finish = (result: CodeResult) => { if (current) setLoaded({ path, request, result }) }
    void api.readCode(sessionId, path).then(finish, () => finish({ kind: 'error', reason: 'unavailable' }))
    return () => { current = false }
  }, [sessionId, cwd, path, request])

  const result = loaded && loaded.path === path && loaded.request === request ? loaded.result : undefined
  const go = (next: string) => openCode(sessionId, { kind: 'path', path: next })
  const title = target.kind === 'snippet' ? t('Extrait du message', 'Message snippet') : path || cwd.split('/').filter(Boolean).at(-1) || '/'
  const message = result?.kind === 'error' && (result.reason === 'tooLarge' ? t('Ce fichier dépasse 512 Kio.', 'This file exceeds 512 KiB.') : result.reason === 'notText' ? t('Ce fichier ne contient pas de texte UTF-8.', 'This file does not contain UTF-8 text.') : t('Impossible de lire cet emplacement.', 'This location could not be read.'))
  const fullPath = target.kind === 'path' ? [cwd, path].filter(Boolean).join('/') : undefined

  return (
    <aside className="code-pane" aria-label={t('Panneau Code', 'Code panel')}>
      <header>
        <strong>Code</strong><small>{t('Lecture seule', 'Read only')}</small><span className="spacer" />
        {fullPath && <button type="button" aria-label={t('Copier le chemin', 'Copy path')} title={t('Copier le chemin', 'Copy path')} onClick={() => void navigator.clipboard.writeText(fullPath).then(() => toast(t('Chemin copié.', 'Path copied.'), 'info')).catch(() => toast(t('Copie impossible.', 'Could not copy.')))}><IconCopy width={13} height={13} /></button>}
        {fullPath && <button type="button" aria-label={t('Afficher dans le Finder', 'Show in Finder')} title={t('Afficher dans le Finder', 'Show in Finder')} onClick={() => void api.reveal(fullPath).catch(err => toast(errorText(err)))}><IconFolder width={13} height={13} /></button>}
        {target.kind === 'path' && <button type="button" aria-label={t('Actualiser', 'Refresh')} title={t('Actualiser', 'Refresh')} onClick={() => setRequest(n => n + 1)}>↻</button>}
        <button type="button" aria-label={t('Fermer le code', 'Close code')} onClick={closeCode}><IconX /></button>
      </header>
      <div className="code-location">
        {(path || target.kind === 'snippet') && <button type="button" aria-label={t('Dossier parent', 'Parent folder')} title={t('Dossier parent', 'Parent folder')} onClick={() => go(path?.split('/').slice(0, -1).join('/') ?? '')}>←</button>}
        <span title={fullPath ?? title}>{title}</span>
        {target.kind === 'snippet' && target.language && <small>{target.language}</small>}
      </div>
      {target.kind === 'snippet' ? <SourceText key={target.text} text={target.text} language={target.language} />
        : !result ? <p role="status">{t('Chargement…', 'Loading…')}</p>
          : result.kind === 'error' ? <p role="status">{message}</p>
            : result.kind === 'file' ? <SourceText key={`${path}:${target.line}`} text={result.text} language={path?.split('/').at(-1)?.split('.').at(-1)} line={target.line} />
              : <div className="code-entries">
                {!path && <RecentFiles sessionId={sessionId} cwd={cwd} />}
                {result.entries.map(entry => <button type="button" key={entry.name} onClick={() => go([path, entry.name].filter(Boolean).join('/'))}>{entry.directory ? <IconFolder aria-hidden="true" /> : <span className="file-glyph" aria-hidden="true">〈〉</span>}<span>{entry.name}</span>{entry.directory && <IconChevron aria-hidden="true" width={12} />}</button>)}
                {!result.entries.length && <p>{t('Aucun fichier source dans ce dossier.', 'No source files in this folder.')}</p>}
                {result.limited && <p>{t('Affichage limité à 1 000 entrées.', 'Showing up to 1,000 entries.')}</p>}
              </div>}
    </aside>
  )
}
