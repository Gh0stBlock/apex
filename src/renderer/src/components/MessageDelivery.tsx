import { useEffect, useRef, useState } from 'react'
import { RECEIPT_PATIENCE_MS, type ReceiptEngine } from '../../../shared/pendingMessages'
import type { Item } from '../../../shared/types'
import { useI18n } from '../i18n'
import { toast } from '../store'
import { errorText } from './ui'

const TIMER_LIMIT_MS = 2 ** 31 - 1

/** True once the engine should have read the message. A change of engine state starts a new wait: it may be about to read it. */
function useOverdue(sentAt: number | undefined, engine: ReceiptEngine): boolean {
  const [, tick] = useState(0)
  const wait = useRef({ engine, since: sentAt ?? Date.now() })
  if (wait.current.engine !== engine) wait.current = { engine, since: Date.now() }
  const deadline = wait.current.since + RECEIPT_PATIENCE_MS[engine]
  useEffect(() => {
    const left = deadline - Date.now()
    if (left <= 0 || left > TIMER_LIMIT_MS) return
    const timer = setTimeout(() => tick(n => n + 1), left + 20)
    return () => clearTimeout(timer)
  }, [deadline])
  return Date.now() >= deadline
}

/** What is known of a message the engine has not confirmed. A normal wait is one muted word; the check is for the rest. */
export function MessageDelivery({ item, engine = 'working', onCheck }: {
  item: Extract<Item, { kind: 'user' }>
  engine?: ReceiptEngine
  onCheck?: () => Promise<void>
}) {
  const { t } = useI18n()
  const [checking, setChecking] = useState(false)
  const overdue = useOverdue(item.timestamp, engine)
  if (item.delivery === 'queued' && !overdue) {
    return (
      <div className="message-delivery" role="status" title={engine === 'waiting'
        ? t('L’agent le lira après ta réponse.', 'The agent reads it after your answer.')
        : t('L’agent le lit à la fin de son étape en cours.', 'The agent reads it when its current step ends.')}>
        {t('En attente', 'Waiting')}
      </div>
    )
  }
  return (
    <div className="message-delivery overdue">
      <div role="status">{item.delivery === 'queued'
        ? t('En attente de confirmation du moteur', 'Waiting for the engine to acknowledge this message')
        : t('Envoi non confirmé : vérifier le fil avant de renvoyer.', 'Send unconfirmed: check the thread before resending.')}</div>
      {onCheck && (
        <button type="button" className="btn small message-check-delivery" disabled={checking}
          title={t('Relit l’historique sans renvoyer le message.', 'Rereads history without sending this message again.')}
          onClick={() => {
            setChecking(true)
            void Promise.resolve().then(onCheck).catch(e => toast(errorText(e))).finally(() => setChecking(false))
          }}>
          {checking ? t('Vérification…', 'Checking…') : t('Vérifier la réception', 'Check receipt')}
        </button>
      )}
    </div>
  )
}
