import { GROK_API_ORIGIN, parseGrokApiKeyInfo, parseGrokApiModels } from '../shared/grok'
import { modelEffort } from '../shared/accountModels'
import type { Account } from '../shared/types'
import { ApiKeyAccounts, ApiKeyServiceError, ModelsUnavailable, type ApiKeyAccountDeps, type ApiKeyAccountInput, type ApiKeyMetadata } from './apiKeyAccounts'
import { ensureGrokProfile, removeGrokProfile } from './grokRpc'

const keyValue = (value: unknown): string => {
  if (typeof value !== 'string' || !/^xai-[A-Za-z0-9_-]{8,4096}$/.test(value.trim())) {
    throw new Error('Utilise une clé API xAI commençant par xai-.')
  }
  return value.trim()
}

/** Separate xAI API-key account: encrypted key in macOS Keychain via ApiKeyVault, isolated GROK_HOME. */
export class GrokApiAccounts extends ApiKeyAccounts {
  constructor(deps: Omit<ApiKeyAccountDeps, 'ensureProfile'> & { ensureProfile?: ApiKeyAccountDeps['ensureProfile'] }) {
    super(
      {
        ...deps,
        ensureProfile: deps.ensureProfile ?? (dir => {
          const id = dir.split('/').at(-1) ?? ''
          ensureGrokProfile(deps.store.dir, id, true)
          return []
        })
      },
      {
        provider: 'grok-api',
        name: 'Grok API',
        idPrefix: 'gr',
        profileSubdir: 'grok-profiles',
        origin: GROK_API_ORIGIN,
        timeoutMs: 15_000,
        maxResponseBytes: 1024 * 1024,
        cleared: {},
        statusMessages: {
          401: 'Clé API xAI invalide ou révoquée.',
          402: 'Le solde xAI est insuffisant. Ajoute des crédits dans console.x.ai.',
          403: 'Cette clé API xAI n’a pas accès à ce service.',
          429: 'xAI limite temporairement les requêtes. Réessaie plus tard.'
        }
      }
    )
  }

  protected async metadata(key: string): Promise<ApiKeyMetadata> {
    const info = parseGrokApiKeyInfo(await this.read('/v1/api-key', key))
    if (info.blocked || info.disabled) {
      throw new ApiKeyServiceError(403, 'Cette clé API xAI est désactivée ou bloquée.')
    }
    const models = parseGrokApiModels(await this.read('/v1/models', key))
    if (!models.length) {
      throw new ModelsUnavailable('Aucun modèle Grok accessible à cette clé API xAI.')
    }
    return { models }
  }

  create(input: ApiKeyAccountInput): Promise<Account> {
    return this.createAccount(input, keyValue, metadata => {
      const model = metadata.models[0]
      return { defaultModel: model.value, defaultEffort: model.defaultEffort ?? 'high' }
    })
  }

  setKey(id: string, value: string): Promise<void> {
    return this.replaceKey(id, value, keyValue)
  }

  credential(id: string): string {
    return this.keyFor(id)
  }

  remove(id: string): void {
    super.remove(id)
    try { removeGrokProfile(this.deps.store.dir, id) } catch { /* Best-effort profile cleanup. */ }
  }

  protected apply(id: string, metadata: ApiKeyMetadata): void {
    const a = this.account(id)
    const model = metadata.models.find(m => m.value === a.defaultModel) ?? metadata.models[0]
    this.deps.store.patchAccount(id, {
      ...metadata,
      defaultModel: model.value,
      defaultEffort: modelEffort({ ...a, models: metadata.models }, model.value, a.defaultEffort ?? 'high'),
      loggedIn: true,
      checkedAt: Date.now(),
      error: undefined,
      usage: undefined,
      fastMode: undefined,
      email: undefined,
      orgId: undefined,
      accountUuid: undefined,
      loginCode: undefined,
      loginUrl: undefined
    })
  }
}
