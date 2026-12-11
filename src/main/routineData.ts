// Native schedule metadata only. Conversation pins and routine execution are independent.
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import type { RecurringTask } from '../shared/types'

const text = (v: unknown): string | undefined => typeof v === 'string' && v.length ? v.replace(/\u2014/g, '-').slice(0, 500) : undefined

/** Native MCP status uses versioned base58 IDs; the routine API takes the underlying UUID. */
export function routineConnectorUuid(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value)) return value.toLowerCase()
  if (!value.startsWith('mcpsrv_01') || value.length > 80) return undefined
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
  const encoded = value.slice(9)
  if (!encoded) return undefined
  let number = 0n
  for (const char of encoded) {
    const digit = alphabet.indexOf(char)
    if (digit < 0) return undefined
    number = number * 58n + BigInt(digit)
  }
  const hex = number.toString(16).padStart(32, '0')
  if (hex.length !== 32) return undefined
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`
}

export function normalizeRoutines(value: unknown, accountId: string): RecurringTask[] {
  const rows = (value as any)?.data
  if (!Array.isArray(rows)) throw new Error('Réponse inattendue du service de récurrences')
  return rows.filter((r) => r && typeof r.id === 'string' && typeof r.name === 'string').map((r) => ({
    id: r.id, name: text(r.name)!, source: 'cloud', accountId,
    enabled: typeof r.enabled === 'boolean' ? r.enabled : null,
    cron: text(r.cron_expression), timezone: text(r.timezone),
    nextRunAt: text(r.next_run_at), lastRunAt: text(r.last_fired_at), lastStatus: text(r.last_run?.status)
  }))
}

/** The official CLI spills large tool responses to its private tool-results folder. */
export function parseRoutineResponse(raw: string, projectsRoot: string, accountId: string, depth = 0): RecurringTask[] {
  if (depth > 4) throw new Error('Réponse de récurrences trop imbriquée')
  let value: any
  try { value = JSON.parse(raw) } catch {
    const start = raw.indexOf('{')
    if (start >= 0) try { value = JSON.parse(raw.slice(start)) } catch { /* persisted output below */ }
  }
  if (Array.isArray(value?.data)) return normalizeRoutines(value, accountId)
  if (Array.isArray(value)) {
    const parts = value.filter((v) => v?.type === 'text' && typeof v.text === 'string')
    if (parts.length) return parseRoutineResponse(parts.map((v) => v.text).join('\n'), projectsRoot, accountId, depth + 1)
  }
  // Only follow the CLI's spill wrapper, never a path embedded in a routine's prompt/description.
  const saved = !value && /^(?:\s*<persisted-output>|\s*Output too large)/.test(raw)
    ? raw.match(/Full output saved to:\s*([^\n<]+)/i)?.[1]?.trim() : undefined
  if (saved) {
    const file = realpathSync(saved)
    const root = realpathSync(projectsRoot) + sep
    if (!file.startsWith(root) || !file.includes(`${sep}tool-results${sep}`) || !statSync(file).isFile() || statSync(file).size > 4 * 1024 * 1024) {
      throw new Error('Chemin de réponse CLI inattendu')
    }
    return parseRoutineResponse(readFileSync(file, 'utf8'), projectsRoot, accountId, depth + 1)
  }
  throw new Error('Le CLI n’a pas renvoyé la liste des récurrences')
}

export async function localRoutineDefinitions(root: string): Promise<RecurringTask[]> {
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
  const tasks = await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry): Promise<RecurringTask | null> => {
    const file = join(root, entry.name, 'SKILL.md')
    try {
      const content = await readFile(file, 'utf8')
      const header = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1]
      if (!header) return null
      const field = (key: string) => text(header.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))?.[1]?.replace(/^(['"])(.*)\1$/, '$2'))
      return { id: entry.name, name: field('name') ?? entry.name, source: 'local', enabled: null, description: field('description'), path: file }
    } catch { return null }
  }))
  return tasks.filter((t): t is RecurringTask => t !== null).sort((a, b) => a.name.localeCompare(b.name))
}
