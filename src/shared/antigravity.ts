import type {Effort, ModelOption} from './types'

/** The first Google account, which keeps the native Mac sign-in. Additional accounts are `antigravity-<uuid>`. */
export const ANTIGRAVITY_ACCOUNT_ID = 'antigravity-personal'
export const isGoogleAccountId = (id: string | null | undefined): boolean => typeof id === 'string' && id.startsWith('antigravity-')
export const ANTIGRAVITY_REMOTE = 'https://antigravity.google.com/'
export const ANTIGRAVITY_HELP = 'https://antigravity.google/docs/ide/extensions/acp'

export type AntigravityPermissionOption = { id: string; label: string; kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' }

export const geminiEffortById: Record<string, Effort> = { low: 'low', medium: 'medium', high: 'high', extra: 'xhigh', 'extra-high': 'xhigh', xhigh: 'xhigh', max: 'max' }
export const geminiEffortLevels: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']
const preferredFamilies = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-helium', 'gemini-4-hydrogen']

export function defaultGeminiModel(models: readonly ModelOption[], nativeDefault?: string): string | undefined {
  for (const family of preferredFamilies) {
    const variants = models.filter(model => model.value === family || model.value.startsWith(family + '-'))
    if (variants.length) {
      const rank = (model: ModelOption): number => geminiEffortLevels.indexOf(geminiEffortById[model.value.split('-').at(-1)!])
      return variants.sort((left, right) => rank(right) - rank(left))[0].value
    }
  }
  return models.find(option => option.value === nativeDefault)?.value ?? models[0]?.value
}
