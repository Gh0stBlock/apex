import { useCallback, useEffect, useRef, useState, type InputHTMLAttributes, type ReactNode, type RefObject } from 'react'

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function ipcErrorText(err: unknown): string {
  return errorText(err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

/** True for what is gone, or covered by an open dialog or panel it is not part of: gestures there are not meant for it. */
export function behindLayer(element: Element | null | undefined): boolean {
  if (!element?.isConnected || element.closest('.apex-chats:not([data-state="open"])')) return true
  return [...document.querySelectorAll('dialog[open], .modal-backdrop, .apex-chats[data-state="open"]')].some(layer => !layer.contains(element))
}

export function reducedMotion(): boolean {
  try { return matchMedia('(prefers-reduced-motion: reduce)').matches } catch { return false }
}

export function copyToClipboard(text: string): boolean {
  try {
    void navigator.clipboard?.writeText(text)
    return true
  } catch {
    return false
  }
}

export function useCopyState(timeoutMs = 1800): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timerRef.current), [])
  const copy = useCallback((text: string) => {
    if (!copyToClipboard(text)) return
    setCopied(true)
    window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setCopied(false), timeoutMs)
  }, [timeoutMs])
  return [copied, copy]
}

export interface ToggleRowProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'onChange'> {
  checked: boolean
  onChange: (checked: boolean) => void
  children: ReactNode
  small?: boolean
  rowClassName?: string
  'data-jarvis'?: string
}

export function ToggleRow({ checked, onChange, children, small, rowClassName, className, ...rest }: ToggleRowProps) {
  return (
    <label className={rowClassName ? `toggle-row ${rowClassName}` : 'toggle-row'}>
      <span className="toggle-row-text">{children}</span>
      <input
        {...rest}
        className={`switch-input${small ? ' switch-sm' : ''}${className ? ` ${className}` : ''}`}
        type="checkbox"
        role="switch"
        checked={checked}
        onChange={e => onChange(e.target.checked)}
      />
    </label>
  )
}

export function usePopoverDismiss(
  open: boolean,
  refs: readonly RefObject<HTMLElement | null>[],
  onClose: (restoreFocus: boolean) => void,
  options?: { paused?: boolean; ignoreClosest?: string; ignoreModalOnEsc?: boolean; captureEsc?: boolean; extraWindowEvents?: readonly string[] }
): void {
  const refsRef = useRef(refs)
  refsRef.current = refs
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const paused = options?.paused ?? false
  const ignoreClosest = options?.ignoreClosest
  const ignoreModalOnEsc = options?.ignoreModalOnEsc ?? false
  const captureEsc = options?.captureEsc ?? false
  const extraEventsKey = options?.extraWindowEvents?.join(',') ?? ''

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (paused) return
      const node = event.target as Node | null
      if (!node) return
      if (refsRef.current.some(r => r.current?.contains(node))) return
      if (ignoreClosest && node instanceof Element && node.closest(ignoreClosest)) return
      closeRef.current(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (ignoreModalOnEsc && document.querySelector('dialog[open], .modal-backdrop')) return
      event.preventDefault()
      if (captureEsc) event.stopPropagation()
      closeRef.current(true)
    }
    const onExtra = () => closeRef.current(false)
    const extraEvents = extraEventsKey ? extraEventsKey.split(',') : []
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, captureEsc)
    for (const name of extraEvents) window.addEventListener(name, onExtra)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, captureEsc)
      for (const name of extraEvents) window.removeEventListener(name, onExtra)
    }
  }, [open, paused, ignoreClosest, ignoreModalOnEsc, captureEsc, extraEventsKey])
}

export function useDragDismiss(active: boolean, onClear: () => void, options?: { drop?: boolean; blur?: boolean; escape?: boolean }): void {
  const clearRef = useRef(onClear)
  clearRef.current = onClear
  const drop = options?.drop ?? true
  const blur = options?.blur ?? true
  const escape = options?.escape ?? true
  useEffect(() => {
    if (!active) return
    const clear = () => clearRef.current()
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') clear() }
    window.addEventListener('dragend', clear, true)
    if (drop) window.addEventListener('drop', clear, true)
    if (blur) window.addEventListener('blur', clear)
    if (escape) window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('dragend', clear, true)
      if (drop) window.removeEventListener('drop', clear, true)
      if (blur) window.removeEventListener('blur', clear)
      if (escape) window.removeEventListener('keydown', onKey, true)
    }
  }, [active, drop, blur, escape])
}
