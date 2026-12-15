// Runs in Chromium's isolated world. Only a trusted user gesture selects an element.
export function pickPreviewPoint(previous?: string) {
  function describe(element: Element) {
    const path: string[] = []
    for (
      let node: Element | null = element;
      node && node !== document.documentElement;
      node = node.parentElement
    ) {
      if (node.id && document.querySelectorAll('#' + CSS.escape(node.id)).length === 1) {
        path.unshift('#' + CSS.escape(node.id))
        break
      }
      const tag = node.localName
      const siblings = Array.from(node.parentElement?.children ?? []).filter((e) => e.localName === tag)
      path.unshift(tag + (siblings.length > 1 ? ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')' : ''))
    }
    const rect = element.getBoundingClientRect()
    return {
      selector: path.join(' > '),
      label: (element.getAttribute('aria-label') || element.textContent || element.localName)
        .trim()
        .slice(0, 100),
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
      page: location.origin + location.pathname
    }
  }
  if (previous) {
    const element = document.querySelector(previous)
    if (!element) throw Error('Element unavailable')
    return describe(element)
  }
  return new Promise<ReturnType<typeof describe> | null>((resolve) => {
    const overlay = document.createElement('div')
    overlay.style.cssText =
      'all:initial;position:fixed;pointer-events:none;z-index:2147483647;outline:2px solid #8383ff;background:#8383ff20;border-radius:4px'
    const move = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return
      const r = event.target.getBoundingClientRect()
      Object.assign(overlay.style, {
        left: r.x + 'px',
        top: r.y + 'px',
        width: r.width + 'px',
        height: r.height + 'px'
      })
    }
    function finish(element?: Element) {
      clearTimeout(timer)
      overlay.remove()
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerdown', block, true)
      window.removeEventListener('pointerup', block, true)
      window.removeEventListener('click', click, true)
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('blur', cancel)
      resolve(element ? describe(element) : null)
    }
    function cancel() {
      finish()
    }
    function block(event: Event) {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    function click(event: MouseEvent) {
      block(event)
      if (event.isTrusted && event.target instanceof Element) finish(event.target)
    }
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        block(event)
        cancel()
      } else if (event.key === 'Enter' && event.isTrusted && event.target instanceof Element) {
        block(event)
        finish(event.target)
      }
    }
    const timer = setTimeout(cancel, 45000)
    document.documentElement.append(overlay)
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerdown', block, true)
    window.addEventListener('pointerup', block, true)
    window.addEventListener('click', click, true)
    window.addEventListener('keydown', key, true)
    window.addEventListener('blur', cancel)
  })
}
