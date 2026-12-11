// Pixel trail behind the empty "New conversation" view: square pixels light up in the accent colour
// where the mouse moves over the background, stay lit as a dithered disc under a resting pointer, and
// dissolve through a 4x4 ordered-dither pattern, like pixel art. Nothing lights up over the composer.
//
// Cost: nothing at rest. The frame loop only runs while some pixel is changing (at most ~60 fps),
// and the effect is off with reduced motion, without a fine hovering pointer, and while the window
// is hidden. The canvas holds one canvas pixel per 4 CSS px and is upscaled without smoothing, so a
// full window is ~70k pixels instead of ~3.5M at Retina resolution.

import { useEffect, useRef } from 'react'
import './pixel-field.css'

const CELL = 3 // canvas pixels per grid step: a 2x2 lit square and a 1-pixel gap
const SCALE = 4 // CSS px per canvas pixel: a 12 px grid of 8 px squares
const PITCH = CELL * SCALE
const RADIUS = 78 // brush radius, CSS px
const FADE_MS = 240 // heat time constant: a pixel is gone about 0.8 s after the pointer leaves it
const MIN_HEAT = 0.035
const MAX_STAMPS = 32 // per frame, when a fast stroke is interpolated
const FRAME_MS = 15 // at most about 60 frames per second, even on a 120 Hz display
/** Fixed threshold per pixel: as the heat drops, pixels switch off in Bayer order. */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => (v + 0.5) / 16)
/** Four opacity steps, so the glow reads as quantized pixels rather than a smooth gradient. */
const ALPHA = { dark: [0.12, 0.24, 0.4, 0.72], light: [0.1, 0.18, 0.3, 0.5] }
/** Pointer targets over which nothing lights up: the effect belongs to the background. */
const CONTENT = '.composer, .banner, button, a, input, textarea, select, [role="listbox"]'

/** Mixes a #rrggbb colour with white (amount > 0) or black (amount < 0). */
function shade(hex: string, amount: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex)
  if (!m) return hex
  const n = parseInt(m[1], 16), to = amount > 0 ? 255 : 0, k = Math.abs(amount)
  const ch = (v: number) => Math.round(v + (to - v) * k).toString(16).padStart(2, '0')
  return `#${ch(n >> 16)}${ch((n >> 8) & 255)}${ch(n & 255)}`
}

interface Area { c0: number; r0: number; c1: number; r1: number }

export function PixelField() {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current, host = canvas?.parentElement?.parentElement, ctx = canvas?.getContext('2d')
    if (!canvas || !host || !ctx) return

    const finePointer = matchMedia('(hover: hover) and (pointer: fine)')
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
    const darkScheme = matchMedia('(prefers-color-scheme: dark)')

    let cols = 0, rows = 0, raf = 0, lastFrame = 0
    let heat = new Float32Array(0), before = new Float32Array(0)
    let color = '#d97757', core = '#eaa58a', alpha = ALPHA.dark
    // Cells painted by the previous frame: only that area and the new one are repainted.
    let dirty: Area | null = null
    // Pointer, in CSS px relative to the view. `prev` is where the last stroke ended (null = not over
    // the background), `hold` is where it rests: those pixels stay lit.
    let prev: { x: number; y: number } | null = null
    let target: { x: number; y: number } | null = null
    let hold: { x: number; y: number } | null = null
    const buckets: number[][] = [[], [], [], []]

    const clearPointer = () => { prev = null; target = null; hold = null }

    const resize = () => {
      const rect = host.getBoundingClientRect()
      cols = Math.max(1, Math.ceil(rect.width / PITCH))
      rows = Math.max(1, Math.ceil(rect.height / PITCH))
      canvas.width = cols * CELL; canvas.height = rows * CELL
      canvas.style.width = `${cols * PITCH}px`; canvas.style.height = `${rows * PITCH}px`
      heat = new Float32Array(cols * rows)
      before = new Float32Array(cols * rows)
      dirty = null
    }

    /** Raises the heat of the cells around (x, y), keeping the hotter of old and new. */
    const stamp = (x: number, y: number) => {
      const c0 = Math.max(0, Math.floor((x - RADIUS) / PITCH)), c1 = Math.min(cols - 1, Math.floor((x + RADIUS) / PITCH))
      const r0 = Math.max(0, Math.floor((y - RADIUS) / PITCH)), r1 = Math.min(rows - 1, Math.floor((y + RADIUS) / PITCH))
      for (let r = r0; r <= r1; r++) {
        const dy = r * PITCH + PITCH / 2 - y
        for (let c = c0; c <= c1; c++) {
          const dx = c * PITCH + PITCH / 2 - x
          const f = 1 - Math.sqrt(dx * dx + dy * dy) / RADIUS
          if (f <= 0) continue
          const h = f * f * (3 - 2 * f), i = r * cols + c
          if (h > heat[i]) heat[i] = h
        }
      }
    }

    const frame = (now: number) => {
      raf = 0
      if (lastFrame && now - lastFrame < FRAME_MS) { raf = requestAnimationFrame(frame); return }
      const dt = lastFrame ? Math.min(64, now - lastFrame) : 16
      lastFrame = now
      const decay = Math.exp(-dt / FADE_MS)

      before.set(heat)
      for (let i = 0; i < heat.length; i++) {
        const h = heat[i]
        if (h === 0) continue
        const d = h * decay
        heat[i] = d < MIN_HEAT ? 0 : d
      }

      // Interpolate the stroke so a fast move leaves a continuous trail.
      if (target) {
        const from = prev ?? target, dx = target.x - from.x, dy = target.y - from.y
        const steps = Math.min(MAX_STAMPS, Math.max(1, Math.ceil(Math.hypot(dx, dy) / (PITCH * 1.5))))
        for (let s = 1; s <= steps; s++) stamp(from.x + (dx * s) / steps, from.y + (dy * s) / steps)
        prev = target; target = null
      }
      if (hold) stamp(hold.x, hold.y)

      // Keep animating only while some pixel still changes; a resting pointer costs nothing.
      let alive = false
      for (let i = 0; i < heat.length; i++) {
        if (Math.abs(heat[i] - before[i]) > 0.002) { alive = true; break }
      }

      for (const b of buckets) b.length = 0
      let c0 = cols, r0 = rows, c1 = -1, r1 = -1
      for (let i = 0; i < heat.length; i++) {
        const h = heat[i]
        if (h === 0) continue
        const c = i % cols, r = (i / cols) | 0
        if (h <= BAYER[(r & 3) * 4 + (c & 3)] * 0.92) continue
        buckets[Math.min(3, (h * 4) | 0)].push(i)
        if (c < c0) c0 = c; if (c > c1) c1 = c
        if (r < r0) r0 = r; if (r > r1) r1 = r
      }
      const painted: Area | null = c1 >= 0 ? { c0, r0, c1, r1 } : null
      const clear = dirty && painted
        ? { c0: Math.min(dirty.c0, painted.c0), r0: Math.min(dirty.r0, painted.r0), c1: Math.max(dirty.c1, painted.c1), r1: Math.max(dirty.r1, painted.r1) }
        : dirty ?? painted
      if (clear) ctx.clearRect(clear.c0 * CELL, clear.r0 * CELL, (clear.c1 - clear.c0 + 1) * CELL, (clear.r1 - clear.r0 + 1) * CELL)
      dirty = painted

      for (let level = 0; level < 4; level++) {
        const cells = buckets[level]
        if (!cells.length) continue
        ctx.fillStyle = level === 3 ? core : color
        ctx.globalAlpha = alpha[level]
        ctx.beginPath()
        for (const i of cells) ctx.rect((i % cols) * CELL, ((i / cols) | 0) * CELL, CELL - 1, CELL - 1)
        ctx.fill()
      }
      ctx.globalAlpha = 1
      if (alive) raf = requestAnimationFrame(frame)
      else lastFrame = 0
    }

    const wake = () => { if (!raf && document.visibilityState === 'visible') raf = requestAnimationFrame(frame) }
    const readTheme = () => {
      color = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#d97757'
      alpha = darkScheme.matches ? ALPHA.dark : ALPHA.light
      core = shade(color, darkScheme.matches ? 0.35 : -0.18)
      dirty = { c0: 0, r0: 0, c1: cols - 1, r1: rows - 1 } // repaint everything in the new colours
      wake()
    }
    const onLeave = () => { if (!prev && !hold) return; clearPointer(); wake() }
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch' || reducedMotion.matches || !finePointer.matches) return
      if (e.target instanceof Element && e.target.closest(CONTENT)) return onLeave()
      const rect = host.getBoundingClientRect()
      target = hold = { x: e.clientX - rect.left, y: e.clientY - rect.top }
      wake()
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') return
      if (raf) cancelAnimationFrame(raf)
      raf = 0; lastFrame = 0; clearPointer(); heat.fill(0)
      ctx.clearRect(0, 0, canvas.width, canvas.height); dirty = null
    }

    resize(); readTheme()
    const observer = new ResizeObserver(() => { resize(); wake() })
    observer.observe(host)
    host.addEventListener('pointermove', onMove, { passive: true })
    host.addEventListener('pointerleave', onLeave)
    document.addEventListener('visibilitychange', onVisibility)
    darkScheme.addEventListener('change', readTheme)
    return () => {
      if (raf) cancelAnimationFrame(raf)
      observer.disconnect()
      host.removeEventListener('pointermove', onMove)
      host.removeEventListener('pointerleave', onLeave)
      document.removeEventListener('visibilitychange', onVisibility)
      darkScheme.removeEventListener('change', readTheme)
    }
  }, [])

  return <div className="pixel-field" aria-hidden="true"><canvas ref={ref} /></div>
}
