import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'vitest'
import type { SessionSummary } from '../src/shared/types'

export function useTempDirs(prefix: string): () => string {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  return () => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    dirs.push(dir)
    return dir
  }
}

export function makeSessionSummary(id: string, patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    title: `Session ${id}`,
    cwd: '/tmp/work',
    accountId: 'acc-1',
    pinned: false,
    archived: false,
    lastActivityAt: Date.now(),
    source: 'relais',
    hasTranscript: true,
    status: 'idle',
    heldElsewhere: false,
    ...patch
  }
}

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

export const tick = (ms = 80): Promise<void> => new Promise((r) => setTimeout(r, ms))
