import { useState, type MouseEvent } from 'react'
import type { Appearance } from '../../../shared/types'
import { switchAppearance } from '../appearance'
import { useI18n } from '../i18n'
import { api, toast, useApp } from '../store'
import './appearance.css'

/** A small Apex window drawn in one theme's own colors, whatever the current theme is. */
function Miniature({ tone }: { tone: 'light' | 'dark' }) {
  return (
    <span className={`appearance-mini appearance-mini-${tone}`}>
      <span className="appearance-mini-sidebar"><i /><i /><i /></span>
      <span className="appearance-mini-main">
        <span className="appearance-mini-bubble" /><span className="appearance-mini-text" />
        <span className="appearance-mini-text appearance-mini-text-short" /><span className="appearance-mini-composer"><b /></span>
      </span>
    </span>
  )
}

export function AppearanceSettings() {
  const { t } = useI18n()
  const saved = useApp(s => s.prefs.appearance ?? 'system')
  const [pending, setPending] = useState<Appearance | null>(null)
  const current = pending ?? saved
  const options: readonly [Appearance, string][] = [
    ['system', t('Comme macOS', 'Match macOS')],
    ['light', t('Clair', 'Light')],
    ['dark', t('Sombre', 'Dark')]
  ]

  const choose = (value: Appearance, event: MouseEvent<HTMLButtonElement>) => {
    if (value === current || pending) return
    const box = event.currentTarget.getBoundingClientRect()
    // A keyboard press has no pointer position: reveal from the option itself.
    const origin = event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : { x: box.left + box.width / 2, y: box.top + box.height / 2 }
    setPending(value)
    switchAppearance(value, origin, { set: v => api.setAppearance(v) })
      .catch(error => toast((error as Error)?.message || t('Apparence non appliquée.', 'Appearance not applied.')))
      .finally(() => setPending(null))
  }

  return (
    <section className="appearance-settings" aria-labelledby="appearance-title">
      <h3 id="appearance-title">{t('Apparence', 'Appearance')}</h3>
      <div className="appearance-options" role="radiogroup" aria-labelledby="appearance-title">
        {options.map(([value, label]) => (
          <button key={value} type="button" role="radio" aria-checked={current === value}
            className="appearance-option" data-appearance={value} onClick={e => choose(value, e)}>
            <span className="appearance-preview" aria-hidden="true">
              <Miniature tone={value === 'dark' ? 'dark' : 'light'} />
              {value === 'system' && <span className="appearance-split"><Miniature tone="dark" /></span>}
            </span>
            <span className="appearance-name">{label}</span>
          </button>
        ))}
      </div>
    </section>
  )
}
