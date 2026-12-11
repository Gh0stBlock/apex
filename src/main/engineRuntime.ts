// Runtime helpers shared by the conversation engines (Claude, Codex and Google Antigravity) and their
// native connections.

import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import type { LocalMessageFile, MessageFile } from '../shared/fileAttachments'
import type { AccountReserveWindow } from '../shared/quota'
import type { InterruptScope, Item, MessageImage } from '../shared/types'

export type UserItem = Extract<Item, { kind: 'user' }>

/** Up to `length` bytes of a file from `start`: fewer at its end. */
export async function readRange(path: string, start: number, length: number): Promise<Buffer> {
  const handle = await open(path, 'r')
  try {
    const bytes = Buffer.alloc(length)
    let read = 0
    while (read < length) {
      const { bytesRead } = await handle.read(bytes, read, length - read, start + read)
      if (!bytesRead) break
      read += bytesRead
    }
    return bytes.subarray(0, read)
  } finally {
    await handle.close()
  }
}

/** Sets `key` in an insertion-ordered map, then forgets the oldest entries beyond `max`. */
export function boundedSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.set(key, value)
  while (map.size > max) map.delete(map.keys().next().value!)
}

/** Adds `value` to an insertion-ordered set, then forgets the oldest entries beyond `max`. */
export function boundedAdd<T>(set: Set<T>, value: T, max: number): void {
  set.add(value)
  while (set.size > max) set.delete(set.values().next().value!)
}

/**
 * Requests written to one engine process and awaiting their reply. A request is registered before it is
 * written, so its reply can never arrive unmatched; a reply to an unknown or settled id is ignored.
 */
export class PendingCalls<K, T> {
  private calls = new Map<K, { resolve: (value: T) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }>()

  /** Without `timeoutMs`, the request waits for its reply or for `rejectAll`. */
  open(id: K, timeoutMs: number | undefined, timeoutError: () => Error): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
        this.calls.delete(id)
        reject(timeoutError())
      }, timeoutMs)
      this.calls.set(id, { resolve, reject, timer })
    })
  }

  /** Settles a pending request with its result, or rejects it with `error`. False when `id` is not pending. */
  settle(id: K, error: Error | undefined, result?: T): boolean {
    const call = this.calls.get(id)
    if (!call) return false
    this.calls.delete(id)
    clearTimeout(call.timer)
    if (error) call.reject(error)
    else call.resolve(result as T)
    return true
  }

  /** The connection is gone: every request still waiting fails. */
  rejectAll(error: () => Error): void {
    for (const call of this.calls.values()) {
      clearTimeout(call.timer)
      call.reject(error())
    }
    this.calls.clear()
  }
}

/**
 * The stops requested in each conversation, one after the other. `foreground` (Stop/Escape) ends the current
 * response; `local` (Stop local work) also stops the conversation's background work. A pending local stop covers
 * any new request and a pending foreground stop covers a new foreground one; a local request runs after it.
 */
export class Interruptions {
  private pending = new Map<string, { scope: InterruptScope; task: Promise<void> }>()

  /** The pending stop that already covers a new `scope` request. */
  covering(id: string, scope: InterruptScope): Promise<void> | undefined {
    const pending = this.pending.get(id)
    return pending && (pending.scope === 'local' || scope === 'foreground') ? pending.task : undefined
  }

  run(id: string, scope: InterruptScope, stop: () => Promise<void>): Promise<void> {
    const covering = this.covering(id, scope)
    if (covering) return covering
    const previous = this.pending.get(id)?.task.catch(() => undefined)
    const task: Promise<void> = (previous ? previous.then(stop) : stop()).finally(() => {
      if (this.pending.get(id)?.task === task) this.pending.delete(id)
    })
    this.pending.set(id, { scope, task })
    return task
  }

  /** Only an explicit local-work stop gates later sends and settings; its failure leaves the busy checks in charge. */
  async afterLocalStop(id: string): Promise<void> {
    const pending = this.pending.get(id)
    if (pending?.scope === 'local') await pending.task.catch(() => undefined)
  }
}

/** The id the composer proposed for a new conversation when it is UUID-shaped and free, otherwise a new one. */
export function newConversationId(requested: string | undefined, taken: (id: string) => boolean): string {
  return requested && /^[a-f\d-]{36}$/i.test(requested) && !taken(requested) ? requested : randomUUID()
}

/** Attached files as the timeline and the outbox keep them: never their path on this Mac. */
export function publicFiles(files: readonly LocalMessageFile[]): MessageFile[] {
  return files.map(({ path: _path, ...file }) => file)
}

/** The timeline item of a message Apex sends to an engine. */
export function sentUserItem(id: string, text: string, images: number, attachments: MessageImage[] | undefined, files: readonly LocalMessageFile[], delivery?: UserItem['delivery']): UserItem {
  return { id, kind: 'user', text, timestamp: Date.now(), images: images || undefined, attachments, ...(files.length ? { files: publicFiles(files) } : {}), ...(delivery ? { delivery } : {}) }
}

/** ` (5 heures à 91 %, seuil 90 %)`: the reserve window that paused or moved a conversation, or nothing. */
export function reserveDetail(window?: AccountReserveWindow): string {
  return window ? ` (${window.label} à ${Math.round(window.usedPercent)} %, seuil ${window.limitPercent} %)` : ''
}

export function reservePauseNotice(window?: AccountReserveWindow): string {
  return `Marge préservée${reserveDetail(window)} : envoi mis en pause. Reprise automatique dès que les crédits se libèrent.`
}

/** The reserve window fields of a limit pause request. */
export function pauseWindow(window?: Pick<AccountReserveWindow, 'label' | 'usedPercent' | 'limitPercent'>): { windowLabel?: string; usedPercent?: number; limitPercent?: number } {
  return { windowLabel: window?.label, usedPercent: window?.usedPercent, limitPercent: window?.limitPercent }
}
