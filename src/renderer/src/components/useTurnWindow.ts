import { useCallback, useReducer, useRef } from 'react'
import type { ConversationTurn } from '../../../shared/process'

export const TURN_PAGE = 60
/** Asks the open conversations to draw their whole thread, for what moves or reads beyond the turns drawn so far. */
export const DRAW_WHOLE_THREAD = 'apex:draw-whole-thread'

const holds = (turn: ConversationTurn, id: string) => turn.id === id || turn.messages.some(item => item.id === id) || turn.process.some(item => item.id === id)

/**
 * Where to start once the oldest turn drawn is gone from a thread already read. Older items were let go: what is left was on
 * screen, from the first turn. Or a new read gave the turns other ids: as many are drawn as before.
 */
function replaced(before: { turns: readonly ConversationTurn[]; start: number }, turns: readonly ConversationTurn[]): number {
  const places = new Map(turns.map((turn, i) => [turn.id, i])), kept = before.turns.findIndex((turn, i) => i >= before.start && places.has(turn.id))
  return Math.max(0, kept < 0 ? turns.length - (before.turns.length - before.start) : places.get(before.turns[kept].id)! - (kept - before.start))
}

/**
 * A long thread draws its last turns, then a page more each time the reader reaches the top. The oldest turn drawn is remembered
 * by its id: new turns never push it out, and what is on screen stays there. Once drawn to its beginning, a thread stays whole.
 * `reading` is the message the reader left on: it is drawn at once, with a page above it.
 */
export function useTurnWindow(turns: readonly ConversationTurn[], loaded: boolean, reading: string | undefined) {
  const oldest = useRef<{ id?: string; loaded: boolean }>(undefined), [, redraw] = useReducer((n: number) => n + 1, 0)
  const last = Math.max(0, turns.length - TURN_PAGE), latest = useRef({ turns, start: last })
  let start = last
  if (oldest.current) {
    const { id, loaded: known } = oldest.current, at = id === undefined ? 0 : turns.findIndex(turn => turn.id === id)
    start = at >= 0 ? Math.min(last, at) : known ? Math.min(last, replaced(latest.current, turns)) : last
  }
  if (reading && !oldest.current?.loaded) {
    const at = turns.findIndex(turn => holds(turn, reading))
    if (at >= 0) start = Math.min(start, Math.max(0, at - TURN_PAGE))
  }
  if ((loaded || turns.length) && !(oldest.current && oldest.current.id === undefined)) oldest.current = { id: start || !loaded ? turns[start].id : undefined, loaded }

  latest.current = { turns, start }
  /** Draws `count` older turns, after `before`. False when there was nothing more to draw. */
  const drawMore = useCallback((count = TURN_PAGE, before?: () => void): boolean => {
    const { turns: all, start: from } = latest.current, next = Math.max(0, from - count)
    oldest.current = { id: next ? all[next].id : undefined, loaded: true }
    if (!from) return false
    before?.()
    redraw()
    return true
  }, [])
  /** Draws back to the turn that holds this message. */
  const drawTo = useCallback((id: string) => {
    const { turns: all, start: from } = latest.current, at = all.findIndex(turn => holds(turn, id))
    if (at >= 0 && at < from) drawMore(from - at)
  }, [])
  return { start, drawn: start ? turns.slice(start) : turns, drawMore, drawTo }
}
