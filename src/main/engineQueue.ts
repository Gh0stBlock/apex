import { closeSync, openSync, readSync } from 'node:fs'

const ENTRY = Buffer.from('{"type":"queue-operation","operation":"')
const CHUNK = 1 << 20

/**
 * What the engine still has to read: messages, ended tasks, lines of a Monitor. Its own transcript records each arrival
 * and departure, and nothing else tells for all of them (checked on Claude Code 2.1.355).
 */
export class EngineQueue {
  private count = 0
  /** `offset`: where the transcript ended when this engine started. What an earlier one left unread went with it. */
  constructor(readonly path: string | undefined, private offset: number) {}

  /** Undefined when nothing can be read: unknown is never empty. */
  waiting(path: string | undefined): number | undefined {
    if (!path || (this.path && this.path !== path)) return undefined
    let file: number
    try { file = openSync(path, 'r') } catch { return undefined }
    try {
      const buffer = Buffer.allocUnsafe(CHUNK)
      for (;;) {
        const read = readSync(file, buffer, 0, CHUNK, this.offset)
        const chunk = buffer.subarray(0, read)
        // Up to the last whole line; a line longer than a chunk is passed over piece by piece.
        const end = chunk.lastIndexOf(10) + 1 || (read === CHUNK ? CHUNK : 0)
        if (!end) return this.count
        this.scan(chunk.subarray(0, end))
        this.offset += end
      }
    } catch { return undefined } finally { closeSync(file) }
  }

  private scan(lines: Buffer): void {
    for (let at = lines.indexOf(ENTRY); at >= 0; at = lines.indexOf(ENTRY, at + 1)) {
      const from = at + ENTRY.length, operation = lines.toString('latin1', from, from + 7)
      this.count = operation === 'enqueue' ? this.count + 1 : operation.startsWith('popAll') ? 0 : Math.max(0, this.count - 1)
    }
  }
}
