import { providerOf, usageLimited, type Account, type ModelOption, type SessionSummary } from '../../shared/types'
import { getState } from './store'
import { translate } from './i18n'

export function folderName(cwd: string): string {
  const parts = cwd.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? cwd
}

export function shortPath(cwd: string): string {
  return cwd.replace(/^\/Users\/[^/]+/, '~')
}

export function clockTime(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000)
  const sameDay = d.toDateString() === new Date().toDateString()
  const locale = getState().prefs.language === 'en' ? 'en-GB' : 'fr-FR'
  const hm = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  return sameDay ? hm : `${d.toLocaleDateString(locale, { weekday: 'short', day: 'numeric' })} ${hm}`
}

export function relative(ms: number): string {
  const diff = Date.now() - ms
  const min = Math.round(diff / 60000)
  if (getState().prefs.language === 'en') {
    if (min < 1) return 'just now'
    if (min < 60) return `${min} min ago`
    const hours = Math.round(min / 60)
    return hours < 24 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`
  }
  if (min < 1) return 'à l’instant'
  if (min < 60) return `il y a ${min} min`
  const h = Math.round(min / 60)
  if (h < 24) return `il y a ${h} h`
  const d = Math.round(h / 24)
  if (d < 30) return `il y a ${d} j`
  return new Date(ms).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' })
}

export function percent(u: number | undefined): string {
  return u === undefined ? '–' : `${Math.round(u * 100)} %`
}

export function isLimited(a: Account | undefined): boolean {
  return usageLimited(a?.usage)
}

/** When the account will answer again: the reset of its full window. */
export function limitResetsAt(a: Account | undefined): number | undefined {
  const u = a?.usage
  if (!u) return undefined
  const now = Date.now()
  const full = [u.fiveHour, u.sevenDay].filter((w) => w && w.utilization >= 1 && w.resetsAt * 1000 > now)
  return full.length ? Math.max(...full.map((w) => w!.resetsAt)) : u.resetsAt
}

export const EFFORT_LABELS: Record<string, string> = {
  low: 'Faible',
  medium: 'Moyen',
  high: 'Élevé',
  xhigh: 'Très élevé',
  max: 'Max',
  ultra: 'Ultra'
}

export interface Group {
  key: string
  label: string
  sessions: SessionSummary[]
}

export function groupSessions(list: SessionSummary[]): Group[] {
  const startOfToday = new Date()
  startOfToday.setHours(0, 0, 0, 0)
  const t0 = startOfToday.getTime()
  const day = 86400000
  const groups: Group[] = [
    { key: 'pinned', label: 'Épinglées', sessions: [] },
    { key: 'today', label: 'Aujourd’hui', sessions: [] },
    { key: 'yesterday', label: 'Hier', sessions: [] },
    { key: 'week', label: '7 derniers jours', sessions: [] },
    { key: 'month', label: '30 derniers jours', sessions: [] },
    { key: 'older', label: 'Plus ancien', sessions: [] }
  ]
  for (const s of list) {
    const t = s.lastActivityAt
    const g = s.pinned ? 0 : t >= t0 ? 1 : t >= t0 - day ? 2 : t >= t0 - 7 * day ? 3 : t >= t0 - 30 * day ? 4 : 5
    groups[g].sessions.push(s)
  }
  return groups.filter((g) => g.sessions.length).map((g) => ({ ...g, label: translate(g.label) }))
}

/** "claude-opus-5-5" → "Opus 5.5", "claude-fable-5-1[1m]" → "Fable 5.1 (1M)", "haiku" → "Haiku". */
export function prettyModel(value: string): string {
  const oneM = /\[1m\]$/i.test(value)
  const parts = value
    .replace(/\[1m\]$/i, '')
    .replace(/^claude-/, '')
    .split('-')
    .filter((p) => !/^\d{8}$/.test(p))
  const name = parts.filter((p) => !/^\d+$/.test(p)).map((p) => p[0].toUpperCase() + p.slice(1))
  const version = parts.filter((p) => /^\d+$/.test(p)).join('.')
  return `${name.join(' ')}${version ? ' ' + version : ''}${oneM ? ' (1M)' : ''}`
}

/** The Claude version behind an engine choice, so an alias never hides it: "sonnet" → "Sonnet 5",
 *  "opus[1m]" → "Opus 5.5 (1M)", "claude-fable-5-1[1m]" → "Fable 5.1 (1M)". Undefined when the engine
 *  did not resolve it. */
export function claudeModelName(option: ModelOption): string | undefined {
  if (/^claude-/i.test(option.value)) return prettyModel(option.value)
  const resolved = option.resolvedModel
  if (!resolved || !/^claude-/i.test(resolved)) return undefined
  return prettyModel(resolved) + (/\[1m\]$/i.test(option.value) && !/\[1m\]$/i.test(resolved) ? ' (1M)' : '')
}

/** Pinned ids that an alias of the same family has superseded ("claude-fable-5-1" next to "fable" →
 *  Fable 5.2): shown apart, under previous versions, so the current models stay at the top. */
export function previousModelValues(models: ModelOption[]): Set<string> {
  const base = (id: string): string => id.replace(/\[1m\]$/i, '')
  const family = (id: string): string => prettyModel(base(id)).split(' ')[0]
  const latest = new Map<string, string>()
  for (const m of models) if (m.value !== 'default' && !/^claude-/i.test(m.value) && m.resolvedModel && /^claude-/i.test(m.resolvedModel)) latest.set(family(m.resolvedModel), base(m.resolvedModel))
  const previous = new Set<string>()
  for (const m of models) {
    if (!/^claude-/i.test(m.value)) continue
    const current = latest.get(family(m.value))
    if (current && current !== base(m.value)) previous.add(m.value)
  }
  return previous
}

/** A model list entry: the actual version for native Claude accounts, the provider's label otherwise. */
export function modelOptionLabel(option: ModelOption, nativeClaude: boolean): string {
  const name = nativeClaude ? claudeModelName(option) : undefined
  if (option.value === 'default') return name ? `${translate('Par défaut du compte')} · ${name}` : translate('Par défaut du compte')
  return name ?? option.label.replace(/\s*\(recommended\)/i, '')
}

export function modelLabel(value: string | undefined, account: Account | undefined): string {
  const nativeClaude = providerOf(account) === 'claude'
  if (!value || value === 'default') {
    const fallback = account?.models?.find((x) => x.value === 'default')
    const name = fallback && nativeClaude ? claudeModelName(fallback) : undefined
    return name ? `${translate('Par défaut')} · ${name}` : translate('Par défaut du compte')
  }
  const m = account?.models?.find((x) => x.value === value)
  if (m) return modelOptionLabel(m, nativeClaude)
  return prettyModel(value)
}
