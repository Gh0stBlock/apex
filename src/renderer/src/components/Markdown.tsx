import { createContext, memo, useContext, useMemo, useState, type ReactNode } from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { APEX_VIEW_LANGUAGE, APEX_VIEW_LIVE_PER_REPLY, fencedBlockClosed } from '../../../shared/apexView'
import { officialArtifactUrl } from '../../../shared/artifacts'
import { codeLinkTarget } from '../../../shared/codeReader'
import { conversationLinkId } from '../../../shared/conversationLinks'
import type { KnownFiles } from '../../../shared/knownFiles'
import { localFileTarget } from '../../../shared/localFiles'
import { localMediaType } from '../../../shared/localMedia'
import { useI18n } from '../i18n'
import { api, toast } from '../store'
import { ApexView } from './ApexView'
import { ReadCodeButton } from './CodeActions'
import { ConversationLink } from './ConversationLink'
import { IconCheck, IconCopy, IconFolder } from './icons'
import { MediaPreview } from './MediaPreview'
import { OutputActions } from './OutputActions'
import { remarkConversationLinks } from './remarkConversationLinks'
import { remarkDetails } from './remarkDetails'
import { remarkLocalFiles } from './remarkLocalFiles'
import { remarkMediaPreviews } from './remarkMediaPreviews'
import { errorText } from './ui'

export const LocalFileContext = createContext('')
/** Media paths the conversation actually mentioned, used to resolve bare file names in replies. */
export const KnownFilesContext = createContext<KnownFiles | undefined>(undefined)

function FileLink({ target, anchor = '', children }: { target: string; anchor?: string; children: ReactNode }) {
  const { t } = useI18n()
  const cwd = useContext(LocalFileContext)
  const code = codeLinkTarget(target.endsWith(anchor) ? target : target + anchor, cwd)
  const label = t('Afficher dans le Finder', 'Show in Finder')
  return (
    <span className="local-file-with-actions">
      <button type="button" className="local-file-link" data-local-file={target} title={`${label} : ${target}`} aria-label={`${label} : ${target}`} onClick={event => {
        const selection = window.getSelection()
        if (selection?.toString() && selection.anchorNode && event.currentTarget.contains(selection.anchorNode)) return
        void api.reveal(target).catch(err => toast(errorText(err)))
      }}>
        <span className="local-file-label">{children}</span>
        <IconFolder width={13} height={13} aria-hidden="true" />
      </button>
      {code && <ReadCodeButton target={() => code} />}
      <OutputActions target={target} />
    </span>
  )
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node && typeof node === 'object' && 'props' in node) return textOf((node as { props: { children?: ReactNode } }).props.children)
  return ''
}

function CodeBlock({ children, language }: { children?: ReactNode; language?: string }) {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  return (
    <div className="code-block">
      <ReadCodeButton target={() => ({ kind: 'snippet', text: textOf(children).replace(/\n$/, ''), language })} />
      <button type="button" className="copy" title={t('Copier')} onClick={() => {
        void navigator.clipboard.writeText(textOf(children).replace(/\n$/, ''))
          .then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200) })
          .catch(() => toast(t('Copie impossible.', 'Could not copy.')))
      }}>
        {copied ? <IconCheck width={13} height={13} /> : <IconCopy width={13} height={13} />}
      </button>
      <pre>{children}</pre>
    </div>
  )
}

interface Reply { text: string; streaming: boolean; viewStarts: number[] }
const ReplyContext = createContext<Reply>({ text: '', streaming: false, viewStarts: [] })

/** One fixed set: a component created during a render is another component to React, which would remove and recreate what it drew. */
const COMPONENTS: Components = {
  p: ({ node, children }) => node?.properties['data-media-gallery'] ? <div className="media-gallery">{children}</div> : <p>{children}</p>,
  a: function Link({ href, children }) {
    const cwd = useContext(LocalFileContext)
    if (conversationLinkId(href)) return <ConversationLink url={href!}>{children}</ConversationLink>
    const local = localFileTarget(href, cwd, 'link')
    if (local) return <FileLink target={local} anchor={href?.match(/#L\d+(?:C\d+)?$/)?.[0]}>{children}</FileLink>
    return (
      <a href={href} onClick={e => {
        e.preventDefault()
        if (href) void (officialArtifactUrl(href) ? api.openArtifacts(href) : api.openExternal(href)).catch(err => toast(errorText(err)))
      }}>{children}</a>
    )
  },
  code: function Code({ children, className, node }) {
    const cwd = useContext(LocalFileContext)
    const value = textOf(children)
    const local = !className && !value.includes('\n') ? localFileTarget(node?.properties['data-local-file-target'], cwd, 'link') ?? localFileTarget(value, cwd) : undefined
    return <code className={className}>{local ? <FileLink target={local}>{children}</FileLink> : children}</code>
  },
  pre: function Block({ children, node }) {
    const { text, streaming, viewStarts } = useContext(ReplyContext)
    const code = node?.children[0]
    const classes = code?.type === 'element' ? code.properties.className : undefined
    const language = Array.isArray(classes) ? classes.map(String).find(c => c.startsWith('language-'))?.slice(9) : undefined
    if (language === APEX_VIEW_LANGUAGE) {
      const start = node?.position?.start.offset, end = node?.position?.end.offset
      // Blocks re-parsed inside a collapsible section have no position: while streaming they wait for the end.
      const pending = streaming && (start === undefined || end === undefined || !fencedBlockClosed(text.slice(start, end)))
      // Without a position (re-parsed inside <details>) a view is never counted: it waits for a click.
      const ordinal = start === undefined ? -1 : viewStarts.indexOf(start)
      return <ApexView html={textOf(children).replace(/\n$/, '')} pending={pending} deferred={ordinal < 0 || ordinal >= APEX_VIEW_LIVE_PER_REPLY} />
    }
    return <CodeBlock language={language}>{children}</CodeBlock>
  },
  table: ({ children }) => <div className="table-wrap"><table>{children}</table></div>,
  img: function Media({ src, alt }) {
    const cwd = useContext(LocalFileContext)
    const target = typeof src === 'string' ? localFileTarget(src, cwd, 'link') : undefined
    if (target && localMediaType(target)) return <MediaPreview target={target} alt={alt} />
    return src
      ? <a href={src} onClick={e => { e.preventDefault(); void api.openExternal(String(src)).catch(err => toast(errorText(err))) }}>{alt || 'Image'} ↗</a>
      : <span className="muted">[image{alt ? ` : ${alt}` : ''}]</span>
  }
}

/** `streaming`: the reply is still being written, so an unfinished rich view waits for its closing fence. */
export const Markdown = memo(function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const cwd = useContext(LocalFileContext)
  const known = useContext(KnownFilesContext)
  // Where each rich view starts, to keep only the first ones of a reply live.
  const viewStarts = useMemo(() => [...text.matchAll(/^[ \t>]*(`{3,}|~{3,})[ \t]*apex-view\b/gim)].map(m => m.index + m[0].indexOf(m[1])), [text])
  const reply = useMemo(() => ({ text, streaming, viewStarts }), [text, streaming, viewStarts])
  return (
    <div className="md" data-jarvis="never">
      <ReplyContext.Provider value={reply}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkDetails, remarkConversationLinks, remarkLocalFiles, [remarkMediaPreviews, { cwd, known }]]}
          urlTransform={(url, key) => (key === 'href' && conversationLinkId(url)) || localFileTarget(url, cwd, 'link') ? url : defaultUrlTransform(url)}
          components={COMPONENTS}
        >
          {text}
        </ReactMarkdown>
      </ReplyContext.Provider>
    </div>
  )
})
