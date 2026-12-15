import { useEffect, useRef, useState } from 'react'
import type { PreviewCapture } from '../../../shared/workbench'
import { api, toast } from '../store'
import { useI18n } from '../i18n'
import { attachPreview } from './Composer'
import { IconPen, IconX } from './icons'
import './workbench.css'

const baselines = new Map<string, PreviewCapture>()
async function markedFile(point: PreviewCapture, name: string) {
  const img = new Image()
  img.src = 'data:image/jpeg;base64,' + point.image
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = img.naturalWidth
  canvas.height = img.naturalHeight
  const ctx = canvas.getContext('2d')
  if (!ctx) throw Error('Capture unavailable.')
  ctx.drawImage(img, 0, 0)
  ctx.scale(canvas.width / point.viewportWidth, canvas.height / point.viewportHeight)
  ctx.lineWidth = 2
  ctx.strokeStyle = '#7d62ff'
  ctx.strokeRect(point.x + 1, point.y + 1, Math.max(1, point.width - 2), Math.max(1, point.height - 2))
  const blob = await new Promise<Blob>((ok, no) =>
    canvas.toBlob((value) => (value ? ok(value) : no(Error('Capture unavailable.'))), 'image/jpeg', 0.88)
  )
  return new File([blob], name + '.jpg', { type: 'image/jpeg' })
}
export function PreviewFeedback({ session, tab, url }: { session: string; tab: string; url: string }) {
  const { t } = useI18n(),
    key = session + '|' + tab + '|' + new URL(url).pathname
  const [before, setBefore] = useState(() => baselines.get(key)),
    [after, setAfter] = useState<PreviewCapture>(),
    [busy, setBusy] = useState(false)
  const mounted = useRef(true),
    lock = useRef(false),
    dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    if (after) dialog.current?.showModal()
  }, [after])
  const capture = async (compare: boolean) => {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    try {
      const point = await api.previewPoint(session, tab, compare ? before?.selector : undefined)
      if (!point || !mounted.current) return
      if (compare && before) {
        if (
          point.page !== before.page ||
          point.viewportWidth !== before.viewportWidth ||
          point.viewportHeight !== before.viewportHeight
        )
          throw Error(
            t(
              'Reprends la taille et la page de la capture initiale.',
              'Restore the original page and viewport size.'
            )
          )
        setAfter(point)
        return
      }
      await attachPreview(
        session,
        [await markedFile(point, 'Before')],
        t('Retour visuel', 'Visual feedback') +
          ' · ' +
          point.page +
          ' · ' +
          point.viewportWidth +
          '×' +
          point.viewportHeight +
          '\n' +
          point.label +
          ' · ' +
          point.selector +
          '\n' +
          t(
            'Après la modification, montre le même élément à cette taille.',
            'After the change, show the same element at this size.'
          )
      )
      if (baselines.size >= 12) baselines.delete(baselines.keys().next().value!)
      baselines.set(key, point)
      if (mounted.current) {
        setBefore(point)
        toast(t('Capture ajoutée au message.', 'Capture attached to your draft.'), 'info')
      }
    } catch (error) {
      if (mounted.current) toast((error as Error).message)
    } finally {
      lock.current = false
      if (mounted.current) setBusy(false)
    }
  }
  return (
    <div className="preview-feedback">
      <button type="button" className="work-link" disabled={busy} onClick={() => void capture(false)}>
        <IconPen width={13} height={13} />
        {busy
          ? t('Choisis un élément · Échap pour annuler', 'Select an element · Esc to cancel')
          : t('Annoter un élément', 'Annotate an element')}
      </button>
      {before && (
        <button className="work-link" type="button" disabled={busy} onClick={() => void capture(true)}>
          {t('Comparer avec avant', 'Compare with before')}
        </button>
      )}
      {after && before && (
        <dialog ref={dialog} className="work-dialog proof-dialog" onClose={() => setAfter(undefined)}>
          <header>
            <h2>{t('Avant / après', 'Before / after')}</h2>
            <button
              className="icon-button"
              aria-label={t('Fermer', 'Close')}
              onClick={() => dialog.current?.close()}
            >
              <IconX />
            </button>
          </header>
          <div className="proof-pair">
            {[before, after].map((p, i) => (
              <figure key={i}>
                <figcaption>
                  {i ? t('Après', 'After') : t('Avant', 'Before')} · {p.viewportWidth} px
                </figcaption>
                <div className="proof-image">
                  <img src={'data:image/jpeg;base64,' + p.image} alt={p.label} />
                  <i
                    style={{
                      left: (100 * p.x) / p.viewportWidth + '%',
                      top: (100 * p.y) / p.viewportHeight + '%',
                      width: (100 * p.width) / p.viewportWidth + '%',
                      height: (100 * p.height) / p.viewportHeight + '%'
                    }}
                  />
                </div>
              </figure>
            ))}
          </div>
          <footer>
            <button
              type="button"
              className="btn primary"
              disabled={busy}
              onClick={async () => {
                if (lock.current) return
                lock.current = true
                setBusy(true)
                try {
                  const files = await Promise.all([markedFile(before, 'Before'), markedFile(after, 'After')])
                  await attachPreview(session, files, before.page + ' · ' + before.selector)
                  dialog.current?.close()
                } catch (e) {
                  toast((e as Error).message)
                } finally {
                  lock.current = false
                  setBusy(false)
                }
              }}
            >
              {t('Joindre la comparaison', 'Attach comparison')}
            </button>
          </footer>
        </dialog>
      )}
    </div>
  )
}
