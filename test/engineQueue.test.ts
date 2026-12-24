import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EngineQueue } from '../src/main/engineQueue'

const entry = (operation: string, content = ''): string => `${JSON.stringify({ type: 'queue-operation', operation, timestamp: 't', content })}\n`

describe('what the engine still has to read', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'relais-queue-')), 'c.jsonl')
  it('counts from where the engine started, across several reads, and only whole lines', () => {
    writeFileSync(path, entry('enqueue'))
    const queue = new EngineQueue(path, entry('enqueue').length)
    expect(queue.waiting(path)).toBe(0)
    appendFileSync(path, entry('enqueue', 'said {"type":"queue-operation","operation":"enqueue"') + entry('enqueue') + entry('dequeue'))
    expect(queue.waiting(path)).toBe(1)
    appendFileSync(path, entry('remove').slice(0, 30))
    expect(queue.waiting(path)).toBe(1)
    appendFileSync(path, entry('remove').slice(30))
    expect(queue.waiting(path)).toBe(0)
  })
  it('goes past a line longer than what it reads at once', () => {
    writeFileSync(path, `{"type":"user","image":"${'x'.repeat(2_500_000)}"}\n` + entry('enqueue', 'y'.repeat(1_200_000)) + entry('enqueue') + entry('popAll') + entry('enqueue'))
    expect(new EngineQueue(undefined, 0).waiting(path)).toBe(1)
  })
  it('never takes unknown for empty', () => {
    expect(new EngineQueue(undefined, 0).waiting(undefined)).toBeUndefined()
    expect(new EngineQueue(path, 0).waiting(`${path}.moved`)).toBeUndefined()
    expect(new EngineQueue(undefined, 0).waiting(`${path}.absent`)).toBeUndefined()
  })
})
