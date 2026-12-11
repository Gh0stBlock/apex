import { useRef, useState, type DragEvent, type ReactNode } from 'react'
import type { Account } from '../../../shared/types'
import { useI18n } from '../i18n'
import { api, toast } from '../store'
import { IconGrip } from './icons'
import { errorText } from './ui'

const MIME = 'application/x-relais-account'

/** Native drag and drop, initiated only from the grip so editing fields and buttons remain normal. */
export function AccountList({ accounts, children }: { accounts: Account[]; children: (a: Account) => ReactNode }) {
  const { t, language } = useI18n()
  const source = useRef<string | null>(null)
  const [dragged, setDragged] = useState<string | null>(null)
  const [over, setOver] = useState<{ id: string; placement: 'before' | 'after' } | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const [saving, setSaving] = useState(false)

  const reset = () => { source.current = null; setDragged(null); setOver(null) }
  const move = async (id: string, targetId: string, placement: 'before' | 'after') => {
    if (id === targetId || saving) return
    setSaving(true)
    try {
      await api.moveAccount(id, targetId, placement)
      const name = accounts.find(a => a.id === id)?.label ?? 'Compte'
      const target = accounts.find(a => a.id === targetId)?.label ?? ''
      setAnnouncement(language === 'en' ? `${name} moved ${placement} ${target}.` : `${name} déplacé ${placement === 'before' ? 'avant' : 'après'} ${target}.`)
    } catch (e) { toast(errorText(e)) }
    finally { setSaving(false) }
  }
  const placementAt = (e: DragEvent<HTMLElement>): 'before' | 'after' => {
    const b = e.currentTarget.getBoundingClientRect()
    return e.clientY < b.top + b.height / 2 ? 'before' : 'after'
  }

  return (
    <>
      <p className="visually-hidden" id="account-order-help">{t('Glisse la poignée pour changer l’ordre. Au clavier : flèche haut ou bas sur la poignée.')}</p>
      <div className="account-list" aria-label={t('Comptes, dans leur ordre d’affichage', 'Accounts, in display order')} aria-busy={saving}>
        {accounts.map((a, index) => (
          <div key={a.id} data-account-id={a.id}
            className={`account-sortable${dragged === a.id ? ' dragging' : ''}${over?.id === a.id ? ` drop-${over.placement}` : ''}`}
            onDragOver={e => {
              if (!source.current || source.current === a.id || saving) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
              const placement = placementAt(e)
              setOver(old => old?.id === a.id && old.placement === placement ? old : { id: a.id, placement })
            }}
            onDragLeave={e => {
              if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return
              setOver(old => old?.id === a.id ? null : old)
            }}
            onDrop={e => {
              const id = source.current
              if (!id || e.dataTransfer.getData(MIME) !== id) return
              e.preventDefault()
              const placement = placementAt(e)
              reset()
              void move(id, a.id, placement)
            }}>
            <button type="button" className="account-drag-handle"
              aria-label={language === 'en' ? `Move ${a.label}, position ${index + 1} of ${accounts.length}` : `Déplacer ${a.label}, position ${index + 1} sur ${accounts.length}`}
              aria-describedby="account-order-help" title={t('Glisser pour changer l’ordre (ou flèches haut/bas)', 'Drag to reorder (or use up/down arrow keys)')}
              draggable={accounts.length > 1 && !saving} disabled={accounts.length < 2} aria-disabled={saving}
              onDragStart={e => {
                source.current = a.id
                e.dataTransfer.effectAllowed = 'move'
                e.dataTransfer.setData(MIME, a.id)
                const card = e.currentTarget.closest('.account-sortable')
                if (card) { const b = card.getBoundingClientRect(); e.dataTransfer.setDragImage(card, e.clientX - b.left, e.clientY - b.top) }
                setDragged(a.id)
              }}
              onDragEnd={reset}
              onKeyDown={e => {
                if (saving) return
                const adjacent = e.key === 'ArrowUp' ? accounts[index - 1] : e.key === 'ArrowDown' ? accounts[index + 1] : undefined
                if (!adjacent) return
                e.preventDefault()
                void move(a.id, adjacent.id, e.key === 'ArrowUp' ? 'before' : 'after')
              }}>
              <IconGrip />
            </button>
            {children(a)}
          </div>
        ))}
      </div>
      <span className="visually-hidden" role="status" aria-live="polite">{announcement}</span>
    </>
  )
}
