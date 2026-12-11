import { useCallback, useEffect, useRef, useState } from 'react'
import type { AiConversationSearchHit } from '../../../shared/conversationSearch'
import { api } from '../store'

export interface AiConversationSearchState {
  available: boolean
  query: string
  loading: boolean
  done: boolean
  hits: AiConversationSearchHit[]
  error?: string
  run: (overrideQuery?: string) => void
  cancel: () => void
}

interface InternalState {
  query: string
  archived: boolean
  loading: boolean
  done: boolean
  hits: AiConversationSearchHit[]
  error?: string
}

const IDLE: InternalState = { query: '', archived: false, loading: false, done: false, hits: [] }

export function useAiConversationSearch(rawQuery: string, archived: boolean, language: 'fr' | 'en'): AiConversationSearchState {
  const trimmed = rawQuery.trim()
  const available = typeof api.aiSearchConversations === 'function'
  const [state, setState] = useState<InternalState>(IDLE)
  const ticketRef = useRef(0)
  const inFlightRef = useRef(false)

  const abortBackend = useCallback(() => {
    if (!inFlightRef.current) return
    inFlightRef.current = false
    if (typeof api.aiSearchConversations === 'function') {
      void api.aiSearchConversations('').catch(() => undefined)
    }
  }, [])

  // Editing the search input or toggling archived scope resets AI results and aborts any in-flight run.
  useEffect(() => {
    ticketRef.current++
    abortBackend()
    setState(previous => (previous.query || previous.loading || previous.done || previous.error || previous.hits.length ? IDLE : previous))
  }, [trimmed, archived, abortBackend])

  useEffect(() => () => {
    ticketRef.current++
    abortBackend()
  }, [abortBackend])

  const cancel = useCallback(() => {
    ticketRef.current++
    abortBackend()
    setState(IDLE)
  }, [abortBackend])

  const run = useCallback((overrideQuery?: string) => {
    if (typeof api.aiSearchConversations !== 'function') return
    const target = (overrideQuery ?? trimmed).trim()
    if (!target) return
    const ticket = ++ticketRef.current
    inFlightRef.current = true
    setState({ query: target, archived, loading: true, done: false, hits: [] })
    void api.aiSearchConversations(target, { archived, language }).then(
      result => {
        if (ticketRef.current !== ticket) return
        inFlightRef.current = false
        setState({ query: target, archived, loading: false, done: true, hits: result.hits })
      },
      (error: unknown) => {
        if (ticketRef.current !== ticket) return
        inFlightRef.current = false
        const message = error instanceof Error && error.message ? error.message : String(error)
        setState({ query: target, archived, loading: false, done: false, hits: [], error: message })
      }
    )
  }, [trimmed, archived, language])

  const matchesCurrent = state.query === trimmed && state.archived === archived
  return {
    available,
    query: matchesCurrent ? state.query : '',
    loading: matchesCurrent && state.loading,
    done: matchesCurrent && state.done,
    hits: matchesCurrent ? state.hits : [],
    error: matchesCurrent ? state.error : undefined,
    run,
    cancel
  }
}
