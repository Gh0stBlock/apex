import { APEX_MODULES } from '../shared/modules'
import type { ApexModuleBundle, ApexModuleManifest } from './types'

/** Registry-only metadata. Names, taglines, requirements and flags come from the shared catalog (APEX_MODULES). */
const REGISTRY_FIELDS: Record<string, Pick<ApexModuleManifest, 'category' | 'experimental' | 'slots'>> = {
  githubBridge: { category: 'collaboration', slots: ['conversationHeader', 'settingsBody'] },
  remote: { category: 'mobile', slots: ['settingsBody'] },
  delivery: { category: 'developer', slots: ['topBanner', 'settingsBody'] },
  testWallet: { category: 'developer', slots: ['sidebarTools', 'settingsBody'] },
  jarvis: { category: 'voice', experimental: true, slots: ['topBanner', 'conversationHeader', 'settingsBody'] },
  design: { category: 'experimental', slots: ['conversationHeader', 'globalOverlay', 'windowRoute', 'settingsBody'] },
  loadManager: { category: 'developer', slots: ['settingsBody'] },
  apexChats: { category: 'developer', slots: ['sidebarHeader', 'settingsBody'] },
  jarvisAccess: { category: 'voice', experimental: true, slots: ['settingsBody'] }
}

/**
 * Built-in optional Apex modules.
 * Every module has defaultEnabled: false and zero runtime footprint when inactive.
 */
export const BUILTIN_MODULES: readonly ApexModuleBundle[] = Object.entries(REGISTRY_FIELDS).map(([id, fields]) => {
  const { requirement, ...shared } = APEX_MODULES.find(mod => mod.id === id)!
  return { manifest: { ...shared, ...(requirement ? { requirements: requirement } : {}), ...fields, defaultEnabled: false } }
})
