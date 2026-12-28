import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { menuFocusIndex, menuPosition, MenuSearch, type MenuBounds } from '../menuNavigation'
import { IconCheck, IconChevron, IconChevronDown } from './icons'

function menuButtons(root: HTMLElement): HTMLButtonElement[] {
  const items = [...root.querySelectorAll<HTMLButtonElement>('button[role="option"]:not(:disabled), button[role="menuitem"]:not(:disabled)')]
  return items.length ? items : [...root.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
}

interface SurfaceProps {
  id?: string; labelledBy?: string; role: 'listbox' | 'menu'; children: ReactNode; width: number
  anchor?: RefObject<HTMLButtonElement | null>; point?: { x: number; y: number }; align?: 'left' | 'right'; direction?: 'up' | 'down'
  initial?: string; onClose: () => void
}

/** Shared focus, dismissal and viewport geometry for both pickers and context actions. */
export function MenuSurface({ id, labelledBy, role, children, width, anchor, point, align = 'left', direction = 'down', initial, onClose }: SurfaceProps) {
  const ref = useRef<HTMLDivElement>(null), previous = useRef(document.activeElement as HTMLElement | null), restore = useRef(true), search = useRef(new MenuSearch())
  const [position, setPosition] = useState<ReturnType<typeof menuPosition>>(), place = useRef<(() => void) | undefined>(undefined), dismiss = useRef(onClose)
  dismiss.current = onClose
  const close = (focus = true) => { restore.current = focus; if (focus && previous.current?.isConnected) previous.current.focus({ preventScroll: true }); onClose() }

  // New content is measured again; the observer and the listeners below stay.
  useLayoutEffect(() => place.current?.(), [children])
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const update = () => {
      const bounds: MenuBounds = anchor?.current?.getBoundingClientRect() ?? { left: point?.x ?? 8, right: point?.x ?? 8, top: point?.y ?? 8, bottom: point?.y ?? 8 }
      const gap = point ? 0 : 6
      const cap = Math.max(1, Math.floor(window.innerHeight * 0.6))
      // Cap inline maxHeight to available viewport space rather than current scrollHeight so a
      // subpixel overflow + 10px scrollbar never triggers a wrap/unwrap ResizeObserver flicker loop.
      const overflow = Math.max(0, element.scrollHeight - element.clientHeight)
      const measured = Math.min(Math.ceil(element.getBoundingClientRect().height + overflow), cap)
      const placed = menuPosition(bounds, { width, height: measured }, { width: window.innerWidth, height: window.innerHeight }, direction, align, gap)
      const openUp = placed.top < bounds.top
      const available = Math.max(1, Math.floor(openUp ? bounds.top - gap - 8 : window.innerHeight - placed.top - 8))
      const next = { ...placed, maxHeight: Math.min(cap, available) }
      setPosition(cur => cur && cur.left === next.left && cur.top === next.top && cur.width === next.width && cur.maxHeight === next.maxHeight ? cur : next)
    }
    place.current = update; update()
    const resize = new ResizeObserver(update)
    resize.observe(element); if (anchor?.current) resize.observe(anchor.current)
    const scroll = (e: Event) => { if (!(e.target instanceof Node) || !element.contains(e.target)) update() }
    window.addEventListener('resize', update); window.addEventListener('scroll', scroll, true)
    return () => { resize.disconnect(); window.removeEventListener('resize', update); window.removeEventListener('scroll', scroll, true) }
  }, [anchor, point?.x, point?.y, width, direction, align])

  useLayoutEffect(() => {
    const buttons = menuButtons(ref.current!)
    ;(buttons.find(b => b.dataset.value === initial) ?? buttons[0] ?? ref.current)?.focus({ preventScroll: true })
    return () => { if (restore.current && previous.current?.isConnected && (ref.current?.contains(document.activeElement) || document.activeElement === document.body)) previous.current.focus({ preventScroll: true }) }
  }, [])

  useEffect(() => {
    const down = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node) && !anchor?.current?.contains(e.target as Node)) { restore.current = false; dismiss.current() } }
    const blur = () => { restore.current = false; dismiss.current() }
    window.addEventListener('pointerdown', down); window.addEventListener('blur', blur)
    return () => { window.removeEventListener('pointerdown', down); window.removeEventListener('blur', blur) }
  }, [anchor])

  return createPortal(
    <div id={id} ref={ref} role={role} aria-labelledby={labelledBy} tabIndex={-1} className={role === 'menu' ? 'context-menu' : 'popover'}
      style={{ position: 'fixed', width: Math.min(width, window.innerWidth - 16), left: 8, top: 8, ...position }}
      onKeyDown={e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return }
        if (e.key === 'Tab') { close(); return }
        const buttons = menuButtons(e.currentTarget)
        const query = e.key.length === 1 && e.key !== ' ' && !e.metaKey && !e.ctrlKey && !e.altKey ? search.current.type(e.key) : ''
        const index = menuFocusIndex(buttons.map(b => b.textContent ?? ''), buttons.indexOf(document.activeElement as HTMLButtonElement), e.key, query)
        if (index >= 0) { e.preventDefault(); e.stopPropagation(); buttons[index].focus({ preventScroll: true }); buttons[index].scrollIntoView({ block: 'nearest' }) }
      }}>{children}</div>,
    anchor?.current?.closest('dialog') ?? document.body
  )
}

export interface MenuOption<T extends string> {
  value: T; label: ReactNode; hint?: ReactNode; disabled?: boolean
  /** Heading shown above the first option of a group; options of a group must be contiguous. */
  section?: string
  /** Optional expandable sub-options revealed via a disclosure chevron on the right. */
  children?: MenuOption<T>[]
  /** Accessible label for the disclosure chevron button. */
  expandLabel?: string
  /** Allow selecting even when this value equals the current value. */
  allowReselect?: boolean
}

interface Props<T extends string> {
  value: T; options: MenuOption<T>[]; onChange: (v: T) => void; trigger: ReactNode; title?: string; valueLabel?: string
  disabled?: boolean; align?: 'left' | 'right'; direction?: 'up' | 'down'; width?: number; className?: string
}

function OptionButton<T extends string>({ option, selected, child, onSelect, onKeyDown }: {
  option: MenuOption<T>; selected: boolean; child?: boolean; onSelect: (o: MenuOption<T>) => void; onKeyDown?: (e: KeyboardEvent<HTMLButtonElement>) => void
}) {
  return (
    <button type="button" role="option" tabIndex={-1} data-value={option.value} aria-selected={selected}
      className={`popover-item${child ? ' popover-child' : ''}${selected ? ' selected' : ''}`} disabled={option.disabled} onClick={() => onSelect(option)} onKeyDown={onKeyDown}>
      <span className="popover-item-main"><span className="popover-item-label">{option.label}</span>{option.hint && <span className="popover-item-hint">{option.hint}</span>}</span>
      {selected && <IconCheck width={14} height={14} />}
    </button>
  )
}

/** A small popover picker, like the model and mode pickers of the official app. */
export function Picker<T extends string>({ value, options, onChange, trigger, title, valueLabel, disabled, align = 'left', direction = 'up', width = 280, className }: Props<T>) {
  const [open, setOpen] = useState(false), [expanded, setExpanded] = useState<T | null>(null)
  const button = useRef<HTMLButtonElement>(null), id = useId()
  const close = useCallback(() => { setOpen(false); setExpanded(null) }, [])
  useEffect(() => { if (disabled) close() }, [disabled, close])
  const triggerLabel = valueLabel ? [title, valueLabel].filter(Boolean).join(' : ') : title
  const initialFocus = options.some(o => o.value === value) ? value : options.find(o => o.children?.some(c => c.value === value))?.value ?? value
  // Run selection in the option's own handler before unmounting the portal.
  const selectOption = (o: MenuOption<T>) => { try { if (o.value !== value || o.allowReselect) onChange(o.value) } finally { close() } }

  return (
    <div className={`picker${className ? ` ${className}` : ''}`}>
      <button ref={button} id={`${id}-trigger`} type="button" className={`picker-trigger${open ? ' open' : ''}`} disabled={disabled}
        title={triggerLabel} aria-label={triggerLabel} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => setOpen(o => { if (o) setExpanded(null); return !o })} onKeyDown={e => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setOpen(true) } }}>
        {trigger}<IconChevronDown width={12} height={12} />
      </button>
      {open && (
        <MenuSurface id={id} labelledBy={`${id}-trigger`} role="listbox" width={width} anchor={button} direction={direction} align={align} initial={initialFocus} onClose={close}>
          {title && <div className="popover-title">{title}</div>}
          {options.map((o, index) => {
            const isExpanded = !!o.children?.length && expanded === o.value, hasSelectedChild = !!o.children?.some(c => c.value === value)
            return (
              <Fragment key={o.value}>
                {o.section && o.section !== options[index - 1]?.section && <div className="popover-section" role="presentation">{o.section}</div>}
                {o.children?.length ? <>
                  <div className={`popover-group-row${hasSelectedChild ? ' has-selected-child' : ''}`}>
                    <OptionButton option={o} selected={o.value === value} onSelect={selectOption} onKeyDown={e => {
                      if (e.key === 'ArrowRight' && !isExpanded) { e.preventDefault(); e.stopPropagation(); setExpanded(o.value) }
                      else if (e.key === 'ArrowLeft' && isExpanded) { e.preventDefault(); e.stopPropagation(); setExpanded(null) }
                    }} />
                    <button type="button" className={`popover-expand${isExpanded ? ' expanded' : ''}`} tabIndex={-1} aria-expanded={isExpanded} aria-label={o.expandLabel ?? 'Options'} title={o.expandLabel}
                      onClick={e => { e.stopPropagation(); setExpanded(cur => cur === o.value ? null : o.value) }}><IconChevron width={12} height={12} aria-hidden="true" /></button>
                  </div>
                  {isExpanded && (
                    <div className="popover-children" role="group">
                      {o.children.map(child => <OptionButton key={child.value} option={child} selected={child.value === value} child onSelect={selectOption} onKeyDown={e => {
                        if (e.key !== 'ArrowLeft') return
                        e.preventDefault(); e.stopPropagation()
                        const parent = [...(e.currentTarget.closest('.popover')?.querySelectorAll<HTMLButtonElement>('button[role="option"]') ?? [])].find(el => el.dataset.value === o.value)
                        setExpanded(null); parent?.focus({ preventScroll: true })
                      }} />)}
                    </div>
                  )}
                </> : <OptionButton option={o} selected={o.value === value} onSelect={selectOption} />}
              </Fragment>
            )
          })}
        </MenuSurface>
      )}
    </div>
  )
}

export interface ContextAction { label: string; onSelect: () => void; danger?: boolean; manualOnly?: boolean }

/** A context menu positioned at the pointer. */
export function ContextMenu({ x, y, actions, onClose }: { x: number; y: number; actions: ContextAction[]; onClose: () => void }) {
  return (
    <MenuSurface role="menu" width={220} point={{ x, y }} onClose={onClose}>
      {actions.map(a => (
        <button key={a.label} type="button" role="menuitem" tabIndex={-1} className={`popover-item${a.danger ? ' danger' : ''}`}
          data-jarvis={a.danger || a.manualOnly ? 'never' : undefined} onClick={() => { try { a.onSelect() } finally { onClose() } }}>
          {a.label}
        </button>
      ))}
    </MenuSurface>
  )
}
