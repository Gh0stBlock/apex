import {useEffect, useRef, useState} from 'react'
import {DESIGN_PRESETS, type DesignPreset} from '../../../shared/design'
import {api, openDesignPalette, toast, useApp} from '../store'
import {useI18n} from '../i18n'
import {IconBrand, IconChart, IconChevron, IconDesign, IconDocument, IconGlobe, IconImage, IconMotion, IconPen, IconSearch, IconSlides} from './icons'
import './design.css'

export function DesignIcon({preset}: {preset: DesignPreset}) {
  const icons = {ui: IconDesign, animation: IconMotion, website: IconGlobe, dashboard: IconChart,
    logo: IconBrand, presentation: IconSlides, poster: IconDocument, social: IconImage,
    infographic: IconChart, illustration: IconPen, document: IconDocument, freeform: IconPen}
  const Icon = icons[preset]
  return <Icon width={20} height={20} aria-hidden="true" />
}

export function DesignButton() {
  const {t} = useI18n()
  const open = useApp((state) => state.designPaletteOpen)
  return <button type="button" className="btn small no-drag design-trigger" title={t('Ouvrir Design (⌘⇧D)', 'Open Design (⌘⇧D)')} aria-haspopup="dialog" aria-expanded={open} onClick={() => openDesignPalette(true)}><IconDesign aria-hidden="true" />Design</button>
}

export function DesignPalette() {
  const {t} = useI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const launching = useRef(false)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const [busy, setBusy] = useState(false)
  const normalize = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  const presets = DESIGN_PRESETS.filter((preset) => normalize(`${preset.label} ${preset.en} ${preset.description} ${preset.descriptionEn}`).includes(normalize(query.trim())))
  useEffect(() => {
    const element = dialog.current!
    const previous = document.activeElement as HTMLElement | null
    element.showModal()
    element.querySelector('input')?.focus()
    return () => { element.close(); if (previous?.isConnected) previous.focus() }
  }, [])
  useEffect(() => {list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({block: 'nearest'})}, [selected, query])
  const choose = async (preset: DesignPreset) => {
    if (launching.current) return
    launching.current = true
    setBusy(true)
    try { await api.openDesign(preset); openDesignPalette(false) }
    catch (error) { toast((error as Error).message); launching.current = false; setBusy(false) }
  }
  return <dialog ref={dialog} className="design-palette" aria-labelledby="design-palette-title" onCancel={(event) => {event.preventDefault(); openDesignPalette(false)}} onClick={(event) => {if (event.target === event.currentTarget) {const bounds = event.currentTarget.getBoundingClientRect(); if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) openDesignPalette(false)}}}>
    <div className="design-palette-heading"><IconDesign aria-hidden="true" /><h2 id="design-palette-title">Design</h2><span className="spacer" /><kbd>esc</kbd></div>
    <label className="design-search"><IconSearch aria-hidden="true" /><input role="combobox" aria-label={t('Chercher une pré-configuration', 'Find a preset')} aria-controls="design-presets" aria-expanded="true" aria-autocomplete="list" aria-activedescendant={presets[selected] ? `design-preset-${presets[selected].id}` : undefined} placeholder={t('Que veux-tu créer ?', 'What would you like to create?')} value={query} onChange={(event) => {setQuery(event.target.value); setSelected(0)}} onKeyDown={(event) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {event.preventDefault(); if (presets.length) setSelected((value) => (value + (event.key === 'ArrowDown' ? 1 : presets.length - 1)) % presets.length)}
      if (event.key === 'Enter' && presets[selected]) {event.preventDefault(); void choose(presets[selected].id)}
    }} /></label>
    <div ref={list} id="design-presets" className="design-presets" role="listbox" aria-label={t('Pré-configurations', 'Presets')}>
      {presets.map((preset, index) => <button type="button" role="option" id={`design-preset-${preset.id}`} key={preset.id} data-design-preset={preset.id} aria-selected={index === selected} tabIndex={-1} disabled={busy} className={`design-preset${index === selected ? ' selected' : ''}`} onMouseEnter={() => setSelected(index)} onClick={() => void choose(preset.id)}>
        <span className="design-preset-icon"><DesignIcon preset={preset.id} /></span><span className="design-preset-copy"><strong>{t(preset.label, preset.en)}</strong><span>{t(preset.description, preset.descriptionEn)}</span></span><IconChevron width={14} height={14} aria-hidden="true" />
      </button>)}
      {!presets.length && <div className="design-no-results">{t('Aucun résultat', 'No results')}</div>}
    </div>
    <div className="design-palette-footer"><span><kbd>↑</kbd><kbd>↓</kbd> {t('parcourir', 'navigate')}</span><span>{presets.length} {t('formats', 'formats')}</span><span><kbd>↵</kbd> {t('ouvrir dans une page dédiée', 'open a dedicated page')}</span></div>
  </dialog>
}
