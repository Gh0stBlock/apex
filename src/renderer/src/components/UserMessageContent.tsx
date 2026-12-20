import { useEffect, useState } from 'react'
import type { ParsedUserMessage } from '../../../shared/userMessage'
import { useI18n } from '../i18n'
import { ConversationLink, ConversationText } from './ConversationLink'
import { IconChat, IconChevron, IconExternal } from './icons'

interface Props {
  parsed: ParsedUserMessage
  searchHighlight?: boolean
  onInspect?: () => void
}

export function UserMessageContent({ parsed, searchHighlight = false, onInspect }: Props) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (searchHighlight && parsed.collapsible) setOpen(true)
  }, [searchHighlight, parsed.collapsible])

  if (parsed.kind === 'plain') {
    return <ConversationText text={parsed.body} />
  }

  const toggle = () => {
    if (!open) onInspect?.()
    setOpen(value => !value)
  }

  const sizeLabel = parsed.lineCount > 1
    ? `${parsed.lineCount} ${t('lignes', 'lines')}`
    : `${parsed.body.length} ${t('car.', 'chars')}`

  if (parsed.kind === 'long') {
    return (
      <div className={`bubble-long${open ? ' open' : ''}`} data-user-message-kind="long">
        <div className="bubble-long-body">
          <ConversationText text={parsed.body} />
        </div>
        <button type="button" className="bubble-long-toggle" aria-expanded={open} onClick={toggle}>
          <IconChevron className="chev" width={12} height={12} aria-hidden="true" />
          <span>{open ? t('Réduire', 'Collapse') : `${t('Afficher tout', 'Show all')} · ${sizeLabel}`}</span>
        </button>
      </div>
    )
  }

  const kindLabel = parsed.kind === 'conversation' ? t('De', 'From') : 'Agent Chat'

  return (
    <div
      className={`bubble-disclosure${open ? ' open' : ''}${parsed.collapsible ? ' collapsible' : ''}`}
      data-user-message-kind={parsed.kind}
    >
      <div className="bubble-disclosure-head">
        {parsed.collapsible ? (
          <button
            type="button"
            className="bubble-disclosure-trigger"
            aria-expanded={open}
            onClick={toggle}
          >
            <IconChevron className="chev" width={12} height={12} aria-hidden="true" />
            <span className="bubble-disclosure-heading">
              <span className="bubble-disclosure-top">
                <IconChat className="bubble-disclosure-icon" width={12} height={12} aria-hidden="true" />
                <span className="bubble-disclosure-kind">{kindLabel}</span>
                <span className="bubble-disclosure-title" title={parsed.title}>{parsed.title}</span>
                <span className="bubble-disclosure-meta">{sizeLabel}</span>
              </span>
              {!open && parsed.preview && (
                <span className="bubble-disclosure-preview">{parsed.preview}</span>
              )}
            </span>
          </button>
        ) : (
          <div className="bubble-disclosure-static">
            <IconChat className="bubble-disclosure-icon" width={12} height={12} aria-hidden="true" />
            <span className="bubble-disclosure-kind">{kindLabel}</span>
            <span className="bubble-disclosure-title" title={parsed.title}>{parsed.title}</span>
          </div>
        )}
        {parsed.kind === 'conversation' && parsed.sourceUrl && (
          <span className="bubble-source-link">
            <ConversationLink url={parsed.sourceUrl}>
              <span>{t('Ouvrir', 'Open')}</span>
              <IconExternal width={11} height={11} aria-hidden="true" />
            </ConversationLink>
          </span>
        )}
      </div>
      {parsed.body && (
        <div className="bubble-disclosure-body" hidden={parsed.collapsible && !open}>
          <ConversationText text={parsed.body} />
        </div>
      )}
      {parsed.collapsible && open && parsed.lineCount >= 12 && (
        <div className="bubble-disclosure-footer">
          <button type="button" onClick={toggle}>
            <IconChevron className="chev-up" width={11} height={11} aria-hidden="true" />
            <span>{t('Réduire', 'Collapse')}</span>
          </button>
        </div>
      )}
    </div>
  )
}
