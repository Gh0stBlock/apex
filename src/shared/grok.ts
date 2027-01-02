import { antigravityTokens, tokenWithModel, type TokenUsage } from './tokenUsage'
import type { Effort, ModelOption, Provider } from './types'

export const GROK_API_ORIGIN = 'https://api.x.ai'
export const GROK_CONSOLE = 'https://console.x.ai'
export const GROK_HELP = 'https://docs.x.ai/docs/overview'

export function isGrokProvider(provider: Provider | undefined): provider is 'grok' | 'grok-api' {
  return provider === 'grok' || provider === 'grok-api'
}

export const grokEffortById: Record<string, Effort> = {
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  'extra-high': 'xhigh',
  max: 'max'
}
export const grokEffortLevels: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

const NON_TEXT_MODEL = /(?:^|-)(?:image|video|imagine|tts|stt|audio|speech|embed|embedding|whisper|moderation|realtime)(?:-|$)/i
const GROK_ID = /^grok-[a-z0-9._-]{1,100}$/i
const LOGIN_HOSTS = new Set(['accounts.x.ai', 'auth.x.ai', 'grok.com', 'x.ai'])

const cleanText = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.trim()
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max)
    : undefined

function parseEfforts(raw: unknown, fallbackDefault?: unknown): { efforts?: Effort[]; defaultEffort?: Effort } {
  if (!Array.isArray(raw)) return {}
  const efforts: Effort[] = []
  let defaultEffort: Effort | undefined
  for (const item of raw) {
    const val = typeof item === 'string' ? item : typeof item?.value === 'string' ? item.value : typeof item?.id === 'string' ? item.id : undefined
    const mapped = val ? grokEffortById[val.toLowerCase()] : undefined
    if (mapped && !efforts.includes(mapped)) efforts.push(mapped)
    if (mapped && item && typeof item === 'object' && item.default === true) defaultEffort = mapped
  }
  efforts.sort((a, b) => grokEffortLevels.indexOf(a) - grokEffortLevels.indexOf(b))
  if (!defaultEffort && typeof fallbackDefault === 'string') {
    const mapped = grokEffortById[fallbackDefault.toLowerCase()]
    if (mapped && efforts.includes(mapped)) defaultEffort = mapped
  }
  if (!defaultEffort && efforts.length) defaultEffort = efforts.includes('high') ? 'high' : efforts[efforts.length - 1]
  return efforts.length ? { efforts, defaultEffort } : {}
}

function defaultGrokModelLabel(id: string): string {
  return id
    .split('-')
    .map(part => part.toLowerCase() === 'grok' ? 'Grok' : /^\d/.test(part) ? part : part[0]?.toUpperCase() + part.slice(1))
    .join(' ')
}

function rankGrokModel(id: string): number {
  const lower = id.toLowerCase()
  const v = /^grok-(\d+)(?:\.(\d+))?(?:-(.+))?$/.exec(lower)
  if (v) {
    const major = Number(v[1]) || 0
    const minor = Number(v[2]) || 0
    const suffix = v[3] ?? ''
    const penalty = !suffix ? 0 : suffix === 'fast' || suffix === 'fast-reasoning' ? 2 : suffix.includes('mini') ? 5 : 3
    return -(major * 1000 + minor * 10 - penalty)
  }
  if (lower.startsWith('grok-code')) return -3900
  if (lower.startsWith('grok-build')) return -3800
  return 0
}

/** Parses Grok ACP model payloads (`initialize._meta.modelState`, `_x.ai/models/list`, or `session/new` setup). */
export function parseGrokAcpModels(raw: unknown): { models: ModelOption[]; defaultModel?: string; defaultEffort?: Effort } {
  const root = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>
  const state = root.availableModels ? root
    : root.result?.availableModels ? root.result
      : root.models?.availableModels ? root.models
        : root._meta?.modelState?.availableModels ? root._meta.modelState
          : undefined

  const models: ModelOption[] = []
  const seen = new Set<string>()
  if (Array.isArray(state?.availableModels)) {
    for (const item of state.availableModels) {
      const id = typeof item?.modelId === 'string' ? item.modelId : typeof item?.id === 'string' ? item.id : undefined
      if (!id || !GROK_ID.test(id) || seen.has(id)) continue
      seen.add(id)
      const meta = item._meta && typeof item._meta === 'object' ? item._meta : {}
      const label = cleanText(item.name, 100) ?? defaultGrokModelLabel(id)
      const description = cleanText(item.description, 200)
      const contextLength = Number.isSafeInteger(meta.totalContextTokens) && meta.totalContextTokens > 0 ? meta.totalContextTokens : undefined
      const { efforts, defaultEffort } = meta.supportsReasoningEffort === false
        ? {}
        : parseEfforts(meta.reasoningEfforts, meta.reasoningEffort)
      models.push({
        value: id,
        label,
        ...(description ? { description } : {}),
        ...(contextLength ? { contextLength } : {}),
        ...(efforts?.length ? { efforts, defaultEffort } : {})
      })
    }
  }

  if (!models.length && Array.isArray(root.configOptions)) {
    const modelOpt = root.configOptions.find((o: any) => o?.category === 'model' || o?.id === 'model')
    const effortOpt = root.configOptions.find((o: any) => o?.id === 'reasoning_effort' || o?.category === 'thought_level')
    const { efforts, defaultEffort } = parseEfforts(effortOpt?.options, effortOpt?.currentValue)
    const opts = Array.isArray(modelOpt?.options) ? modelOpt.options : []
    for (const item of opts) {
      const id = typeof item?.value === 'string' ? item.value : undefined
      if (!id || !GROK_ID.test(id) || seen.has(id)) continue
      seen.add(id)
      models.push({
        value: id,
        label: cleanText(item.name, 100) ?? defaultGrokModelLabel(id),
        ...(cleanText(item.description, 200) ? { description: cleanText(item.description, 200) } : {}),
        ...(efforts?.length ? { efforts, defaultEffort } : {})
      })
    }
  }

  const nativeCurrent = typeof state?.currentModelId === 'string'
    ? state.currentModelId
    : Array.isArray(root.configOptions)
      ? root.configOptions.find((o: any) => o?.category === 'model' || o?.id === 'model')?.currentValue
      : undefined
  const defaultModel = models.find(m => m.value === nativeCurrent)?.value ?? models[0]?.value
  const defaultEffort = models.find(m => m.value === defaultModel)?.defaultEffort
  return { models, defaultModel, defaultEffort }
}

/** Parses `GET https://api.x.ai/v1/models` into selectable Grok agent/text models. */
export function parseGrokApiModels(payload: unknown): ModelOption[] {
  const rows = (payload as { data?: unknown })?.data
  if (!Array.isArray(rows)) throw new Error('Catalogue xAI illisible.')
  const seen = new Set<string>()
  const models: ModelOption[] = []
  for (const row of rows.slice(0, 256)) {
    const id = typeof row?.id === 'string' ? row.id.trim() : ''
    if (!id || !GROK_ID.test(id) || NON_TEXT_MODEL.test(id) || seen.has(id)) continue
    seen.add(id)
    const lower = id.toLowerCase()
    const efforts: Effort[] | undefined =
      /^grok-4\.(?:[6-9]|\d{2,})(?:$|-)/.test(lower) ? ['low', 'medium', 'high', 'xhigh']
        : /^grok-4\.5(?:$|-)/.test(lower) ? ['low', 'medium', 'high']
          : lower.includes('reasoning') || lower === 'grok-4' || lower.startsWith('grok-code') ? ['low', 'medium', 'high']
            : undefined
    models.push({
      value: id,
      label: defaultGrokModelLabel(id),
      ...(efforts ? { efforts, defaultEffort: 'high' as Effort } : {})
    })
  }
  return models.sort((a, b) => rankGrokModel(a.value) - rankGrokModel(b.value) || a.value.localeCompare(b.value))
}

export interface GrokApiKeyInfo {
  name?: string
  teamId?: string
  blocked: boolean
  disabled: boolean
}

/** Parses `GET https://api.x.ai/v1/api-key` without retaining any key material. */
export function parseGrokApiKeyInfo(payload: unknown): GrokApiKeyInfo {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Réponse de vérification xAI illisible.')
  }
  const raw = payload as Record<string, unknown>
  return {
    name: cleanText(raw.name, 100),
    teamId: cleanText(raw.team_id, 100),
    blocked: raw.api_key_blocked === true || raw.team_blocked === true,
    disabled: raw.api_key_disabled === true
  }
}

export interface GrokAuthInfo {
  methodId?: string
  email?: string
  orgName?: string
  teamId?: string
  blockedReason?: string
}

/** Parses `_x.ai/auth/info` from Grok ACP. */
export function parseGrokAuthInfo(raw: unknown): GrokAuthInfo {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const data = raw as Record<string, unknown>
  const methodId = cleanText(data.methodId, 64)
  const email = cleanText(data.email, 200)
  const orgName = cleanText(data.teamName, 100) ?? cleanText(data.organizationName, 100)
  const teamId = cleanText(data.teamId, 100) ?? cleanText(data.organizationId, 100)
  const blockedReason = cleanText(data.userBlockedReason, 240)
    ?? (Array.isArray(data.teamBlockedReasons) ? cleanText(data.teamBlockedReasons[0], 240) : undefined)
  return { methodId, email, orgName, teamId, blockedReason }
}

/** Validates `_x.ai/auth/get_url` payload: accepts only official xAI/Grok HTTPS hosts and clean device codes. */
export function grokLoginUrl(raw: unknown): { url?: string; code?: string; mode?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const data = raw as Record<string, unknown>
  let url: string | undefined
  let code: string | undefined
  if (typeof data.auth_url === 'string' && data.auth_url.trim()) {
    try {
      const parsed = new URL(data.auth_url.trim())
      if (parsed.protocol === 'https:' && !parsed.port && !parsed.username && !parsed.password && LOGIN_HOSTS.has(parsed.hostname)) {
        url = parsed.href
        const paramCode = parsed.searchParams.get('user_code') ?? parsed.searchParams.get('code')
        if (paramCode && /^[A-Z0-9-]{4,24}$/i.test(paramCode.trim())) code = paramCode.trim().toUpperCase()
      }
    } catch { /* Ignore malformed URL. */ }
  }
  if (!code && typeof data.short_code === 'string' && /^[A-Z0-9-]{4,24}$/i.test(data.short_code.trim())) {
    code = data.short_code.trim().toUpperCase()
  }
  const mode = cleanText(data.mode, 32)
  return { url, code, mode }
}

/** Parses token usage reported on Grok ACP prompt responses or updates. */
export function grokTokens(value: unknown, model?: unknown): TokenUsage | undefined {
  const direct = antigravityTokens(value, model)
  if (direct) return direct
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  const num = (v: unknown): number | undefined => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined
  const inputRaw = num(raw.inputTokens ?? raw.input_tokens ?? raw.promptTokens ?? raw.prompt_tokens)
  const outputRaw = num(raw.outputTokens ?? raw.output_tokens ?? raw.completionTokens ?? raw.completion_tokens)
  if (inputRaw === undefined || outputRaw === undefined) return undefined
  const cacheRead = num(raw.cachedReadTokens ?? raw.cachedInputTokens ?? raw.cached_input_tokens ?? raw.cache_read_tokens) ?? 0
  const cacheWrite = num(raw.cachedWriteTokens ?? raw.cache_write_tokens) ?? 0
  const reasoning = num(raw.reasoningTokens ?? raw.reasoning_tokens ?? raw.thoughtTokens ?? raw.thought_tokens) ?? 0
  const totalRaw = num(raw.totalTokens ?? raw.total_tokens)
  const fresh = cacheRead <= inputRaw && totalRaw !== undefined && inputRaw + outputRaw === totalRaw
    ? inputRaw - cacheRead
    : inputRaw
  const output = totalRaw !== undefined && fresh + cacheRead + cacheWrite + outputRaw + reasoning === totalRaw
    ? outputRaw + reasoning
    : outputRaw
  const total = fresh + cacheRead + cacheWrite + output
  if (totalRaw !== undefined && total !== totalRaw) return undefined
  return total > 0 ? tokenWithModel({ input: fresh, output, cacheRead, cacheWrite, total }, model) : undefined
}
