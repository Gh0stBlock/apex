import { useEffect, useState } from 'react'
import type { ParsedUserMessage, TrafficMessage } from '../../../shared/userMessage'
import { useI18n } from '../i18n'
import { ConversationText } from './ConversationLink'
import { IconChevron } from './icons'

interface Props {
  parsed: Exclude<ParsedUserMessage, TrafficMessage>
  searchHighlight?: boolean
  onInspect?: () => void
}

export function UserMessageContent({ parsed, searchHighlight = false, onInspect }: Props) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (searchHighlight) setOpen(true)
  }, [searchHighlight])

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
