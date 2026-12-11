export const MAX_CONVERSATION_FIND_MATCHES = 1000

export interface TextRangeMatch {
  start: number
  end: number
}

export interface SegmentRangeMatch {
  startSegment: number
  startOffset: number
  endSegment: number
  endOffset: number
}

const stripDiacritics = (value: string): string =>
  value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()

/**
 * Accent- and case-insensitive substring matcher across one or more text segments
 * (for example, adjacent DOM text nodes inside a rendered message containing bold/code spans).
 */
export function findSegmentRanges(
  segments: readonly string[],
  query: string,
  limit = MAX_CONVERSATION_FIND_MATCHES
): { matches: SegmentRangeMatch[]; truncated: boolean } {
  const needle = stripDiacritics(query.trim())
  if (!needle || limit <= 0) return { matches: [], truncated: false }

  let folded = ''
  const segIdx: number[] = []
  const starts: number[] = []
  const ends: number[] = []

  for (let s = 0; s < segments.length; s++) {
    const raw = segments[s]
    let i = 0
    while (i < raw.length) {
      const cp = raw.codePointAt(i)!
      const len = cp > 0xffff ? 2 : 1
      const piece = stripDiacritics(raw.slice(i, i + len))
      for (let k = 0; k < piece.length; k++) {
        folded += piece[k]
        segIdx.push(s)
        starts.push(i)
        ends.push(i + len)
      }
      i += len
    }
  }

  const matches: SegmentRangeMatch[] = []
  let from = 0
  let truncated = false
  while (from <= folded.length - needle.length) {
    const idx = folded.indexOf(needle, from)
    if (idx < 0) break
    if (matches.length >= limit) {
      truncated = true
      break
    }
    const last = idx + needle.length - 1
    matches.push({
      startSegment: segIdx[idx],
      startOffset: starts[idx],
      endSegment: segIdx[last],
      endOffset: ends[last]
    })
    from = idx + needle.length
  }

  return { matches, truncated }
}

export function findTextRanges(raw: string, query: string, limit = MAX_CONVERSATION_FIND_MATCHES): TextRangeMatch[] {
  return findSegmentRanges([raw], query, limit).matches.map((m) => ({ start: m.startOffset, end: m.endOffset }))
}
