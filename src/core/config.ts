import { LOCAL_CONFIG } from '../modules/local'

export interface ExtraCategoryConfig {
  id: string
  label: { en: string; fr: string }
}

export interface ExtraWalletTokenConfig {
  chainId: number
  symbol: string
  address: string
  decimals: number
  maxPerRequest?: number
}

export interface CoreDocsUrls {
  privacy: string
  workerSource: string
  publicStats: string
  license: string
}

export interface CoreConfig {
  appName: string
  bundleId: string
  userDataFolder: string
  githubReleasesRepo: string
  telemetryEndpoint: string
  /** Set to true only by official signed release builds; forks and local dev builds stay false. */
  officialBuild: boolean
  /** Gate optional Autofix PR risk badges; hidden by default for generic repositories. */
  showDeliveryAutofix: boolean
  extraCategories: readonly ExtraCategoryConfig[]
  extraWalletTokens: readonly ExtraWalletTokenConfig[]
  docsUrls: CoreDocsUrls
}

export const DEFAULT_CORE_CONFIG: CoreConfig = {
  appName: 'Apex',
  bundleId: 'com.apex.desktop',
  userDataFolder: 'Apex',
  githubReleasesRepo: 'Gh0stBlock/apex',
  telemetryEndpoint: 'https://t.apex.app',
  officialBuild: false,
  showDeliveryAutofix: false,
  extraCategories: [],
  extraWalletTokens: [],
  docsUrls: {
    privacy: 'https://github.com/Gh0stBlock/apex/blob/main/PRIVACY.md',
    workerSource: 'https://github.com/Gh0stBlock/apex/tree/main/telemetry-worker',
    publicStats: 'https://t.apex.app/v1/stats',
    license: 'https://fsl.software/'
  }
}

export function resolveCoreConfig(overrides?: Partial<CoreConfig>): CoreConfig {
  const mergedDocs: CoreDocsUrls = {
    ...DEFAULT_CORE_CONFIG.docsUrls,
    ...(overrides?.docsUrls ?? {})
  }
  return {
    ...DEFAULT_CORE_CONFIG,
    ...(overrides ?? {}),
    extraCategories: overrides?.extraCategories ?? DEFAULT_CORE_CONFIG.extraCategories,
    extraWalletTokens: overrides?.extraWalletTokens ?? DEFAULT_CORE_CONFIG.extraWalletTokens,
    docsUrls: mergedDocs
  }
}

export const CORE_CONFIG: Readonly<CoreConfig> = Object.freeze(resolveCoreConfig(LOCAL_CONFIG))
