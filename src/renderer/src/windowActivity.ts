// Marks the window as inactive while Apex is in the background (another app has focus, or the
// window is hidden). The CSS then pauses the endless indicators (agent orbit, spinner, streaming
// caret): a paused animation asks Chromium for no frames, so a visible but unfocused Apex window
// stops redrawing up to 120 times a second while conversations run.

export function trackWindowActivity(root: HTMLElement = document.documentElement): () => void {
  const sync = (): void => { root.classList.toggle('window-inactive', document.hidden || !document.hasFocus()) }
  window.addEventListener('focus', sync)
  window.addEventListener('blur', sync)
  document.addEventListener('visibilitychange', sync)
  sync()
  return () => {
    window.removeEventListener('focus', sync)
    window.removeEventListener('blur', sync)
    document.removeEventListener('visibilitychange', sync)
    root.classList.remove('window-inactive')
  }
}
