import {useEffect, useRef, useState} from 'react'
import {DESIGN_PRESETS, type DesignPreset} from '../../../shared/design'
import {api, openDesignPalette, toast} from '../store'
import {useI18n} from '../i18n'
import {DesignIcon} from './DesignPalette'
import {IconCopy, IconDesign, IconPlus} from './icons'

function DesignBrief({preset}: {preset: DesignPreset}) {
  const {t} = useI18n()
  const [brief, setBrief] = useState(() => sessionStorage.getItem(`design-brief:${preset}`) ?? '')
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const launching = useRef(false)
  const option = DESIGN_PRESETS.find((option) => option.id === preset)!
  useEffect(() => {sessionStorage.setItem(`design-brief:${preset}`, brief)}, [brief, preset])
  const submit = async () => {
    if (!brief.trim() || launching.current) return
    launching.current = true
    setBusy(true)
    try {await api.handoffDesign({preset, brief}); setCopied(true)}
    catch (error) {toast((error as Error).message)}
    finally {setBusy(false); launching.current = false}
  }
  return <div className="design-brief-wrap"><form className="design-brief" onSubmit={(event) => {event.preventDefault(); void submit()}}>
    <div className="design-brief-icon"><DesignIcon preset={preset} /></div>
    <p className="design-eyebrow">{t(option.label, option.en)}</p>
    <h1>{t('Donne forme à ton idée.', 'Give your idea a shape.')}</h1>
    <p className="design-brief-sub">{t(option.description, option.descriptionEn)}</p>
    <label className="visually-hidden" htmlFor="design-brief">{t('Décris ton projet', 'Describe your project')}</label>
    <textarea id="design-brief" autoFocus maxLength={20000} placeholder={t('Décris ce que tu veux créer…', 'Describe what you want to create…')} value={brief} disabled={busy} onChange={(event) => {setBrief(event.target.value); setCopied(false)}} onKeyDown={(event) => {if (event.key === 'Enter' && event.metaKey) {event.preventDefault(); void submit()}}} />
    <div className="design-brief-actions"><span className="design-handoff-hint">{t('Dans Artifacts, choisis Design et colle ton brief.', 'Choose Design in Artifacts and paste your brief.')}</span><span className="spacer" /><button type="submit" className="btn primary design-create" disabled={busy || !brief.trim()}><IconCopy width={14} height={14} aria-hidden="true" />{t(busy ? 'Ouverture…' : 'Copier et ouvrir Artifacts ↗', busy ? 'Opening…' : 'Copy and open Artifacts ↗')}</button></div>
    <p className="design-privacy" role="status">{copied ? t('Brief copié. Ton brief est prêt pour Artifacts.', 'Brief copied. Your brief is ready for Artifacts.') : t('L’éditeur utilise le compte connecté sur Claude.', 'The editor uses the account signed in to Claude.')}</p>
  </form></div>
}

export function DesignPage({preset}: {preset: DesignPreset}) {
  const {t} = useI18n()
  const option = DESIGN_PRESETS.find((option) => option.id === preset)!
  return <section className="design-page"><header className="design-header drag"><div className="design-traffic-space" /><IconDesign aria-hidden="true" /><strong>Design</strong><span className="design-header-preset">{t(option.label, option.en)}</span><span className="spacer" /><button type="button" className="btn small no-drag" onClick={() => openDesignPalette(true)}><IconPlus width={13} height={13} aria-hidden="true" />{t('Nouveau design', 'New design')}</button></header>
    <DesignBrief preset={preset} />
  </section>
}
