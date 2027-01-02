// Central registry of optional Apex modules. Every custom/opt-in feature registers here so
// first-run setup, Settings > Modules, main-process lifecycle and UI entry points stay in sync.

export const PREF_MODULE_IDS = [
  'delivery',
  'githubBridge',
  'testWallet',
  'jarvis',
  'design',
  'loadManager',
  'apexChats',
  'jarvisAccess'
] as const

export type PrefModuleId = (typeof PREF_MODULE_IDS)[number]
type ModuleId = PrefModuleId | 'remote'
export type ModulePrefs = Record<PrefModuleId, boolean>

export interface ModuleText {
  fr: string
  en: string
}

export interface ModuleDefinition {
  id: ModuleId
  name: ModuleText
  tagline: ModuleText
  where: ModuleText
  requirement?: ModuleText
  /** Shown as a checkbox card during first-run guided setup. */
  showInSetup: boolean
  /** Protected from voice control (wallet, remote access). */
  sensitive?: boolean
  /** Marked as a developer-only module in Settings. */
  developerOnly?: boolean
}

/** Every optional module starts off on a fresh installation. */
export const DEFAULT_MODULES: ModulePrefs = modulePrefs(() => false)

function modulePrefs(value: (id: PrefModuleId) => boolean): ModulePrefs {
  return Object.fromEntries(PREF_MODULE_IDS.map(id => [id, value(id)])) as ModulePrefs
}

export const APEX_MODULES: readonly ModuleDefinition[] = [
  {
    id: 'delivery',
    name: { fr: 'Delivery (suivi GitHub)', en: 'Delivery (GitHub tracking)' },
    tagline: {
      fr: 'Suit tes branches locales, pull requests et déploiements dev, staging et production dans une barre dédiée.',
      en: 'Track local branches, pull requests and dev, staging and production deployments in a collapsible top bar.'
    },
    where: { fr: 'Barre haute', en: 'Top bar' },
    requirement: { fr: 'Git & gh CLI', en: 'Git & gh CLI' },
    showInSetup: true
  },
  {
    id: 'githubBridge',
    name: { fr: 'Agent Chat', en: 'Agent Chat' },
    tagline: {
      fr: 'Un chat ultra simple partagé avec ton équipe et tes agents via un seul lien.',
      en: 'An ultra-simple shared chat room for you, your team and your agents through one link.'
    },
    where: { fr: 'Barre haute (Agent Chat) + MCP', en: 'Top bar (Agent Chat) + MCP' },
    requirement: { fr: 'gh CLI', en: 'gh CLI' },
    showInSetup: true
  },
  {
    id: 'testWallet',
    name: { fr: 'Wallet de test EVM', en: 'EVM Test Wallet' },
    tagline: {
      fr: 'Crée ou charge un coffre EVM chiffré sur ce Mac avec outils MCP et validation locale explicite à chaque transfert.',
      en: 'Create or load a local encrypted EVM vault on this Mac with MCP funding tools and explicit native approval per transfer.'
    },
    where: { fr: 'Outils latéraux + MCP', en: 'Sidebar tools + MCP' },
    requirement: { fr: 'Chiffrement local macOS', en: 'macOS Keychain encryption' },
    showInSetup: false,
    sensitive: true
  },
  {
    id: 'jarvis',
    name: { fr: 'Jarvis (contrôle vocal)', en: 'Jarvis (voice control)' },
    tagline: {
      fr: 'Pilote Apex à la voix avec reconnaissance locale sur ce Mac et annonces vocales de fin de tâche.',
      en: 'Control Apex by voice with on-device speech recognition and spoken completion announcements.'
    },
    where: { fr: 'Barre haute (⌥⌘J)', en: 'Top bar (⌥⌘J)' },
    requirement: { fr: 'macOS 26+ · Expérimental', en: 'macOS 26+ · Experimental (FR)' },
    showInSetup: false
  },
  {
    id: 'remote',
    name: { fr: 'Accès iPhone (Tailscale)', en: 'iPhone Companion (Tailscale)' },
    tagline: {
      fr: 'Suis et poursuis tes conversations depuis l’app Apex sur iPhone, uniquement sur ton réseau privé Tailscale.',
      en: 'Follow and continue conversations from the Apex iPhone app over your private Tailscale network.'
    },
    where: { fr: 'Réglages > Modules', en: 'Settings > Modules' },
    requirement: { fr: 'Tailscale', en: 'Tailscale' },
    showInSetup: true,
    sensitive: true
  },
  {
    id: 'design',
    name: { fr: 'Design Studio', en: 'Design Studio' },
    tagline: {
      fr: 'Palette rapide de briefs visuels (UI, slides, dashboards, affiches) ouverts dans une page dédiée.',
      en: 'Quick palette of visual design presets (UI, slides, dashboards, posters) opened in a dedicated workspace.'
    },
    where: { fr: 'Barre haute (⌘⇧D)', en: 'Top bar (⌘⇧D)' },
    showInSetup: false
  },
  {
    id: 'loadManager',
    name: { fr: 'Load Manager', en: 'Load Manager' },
    tagline: {
      fr: 'Met les commandes lourdes en file, garde de la marge sur ce Mac et envoie ce qui peut partir vers tes machines.',
      en: 'Queues heavy commands, keeps cores free on this Mac and sends eligible work to your remote machines first.'
    },
    where: { fr: 'Activité > Load Manager', en: 'Activity > Load Manager' },
    showInSetup: false
  },
  {
    id: 'apexChats',
    name: { fr: 'Chats dev Apex', en: 'Apex Dev Chats' },
    tagline: {
      fr: 'Raccourci en haut de la barre latérale vers les fils de développement locaux Apex Mac et iPhone.',
      en: 'Sidebar header shortcut to local Apex Mac and iPhone development chats (source checkout required).'
    },
    where: { fr: 'Haut barre latérale', en: 'Sidebar header' },
    requirement: { fr: 'Source locale Apex', en: 'Local Apex source' },
    showInSetup: false,
    developerOnly: true
  },
  {
    id: 'jarvisAccess',
    name: { fr: 'Accès de Jarvis', en: 'Jarvis access' },
    tagline: {
      fr: 'Laisse l’app vocale Jarvis chercher, ouvrir et lire tes conversations, écrans et quotas. Écrire, lancer, arrêter ou ranger demande une touche. Jamais d’autorisation, de compte ni de suppression.',
      en: 'Lets the Jarvis voice app find, open and read your conversations, screens and quotas. Writing, starting, stopping or tidying up needs a key press. Never an approval, an account or a deletion.'
    },
    where: { fr: 'App vocale Jarvis', en: 'Jarvis voice app' },
    requirement: { fr: 'App Jarvis sur ce Mac', en: 'Jarvis app on this Mac' },
    showInSetup: false,
    sensitive: true,
    developerOnly: true
  }
] as const

export function isPrefModuleId(value: unknown): value is PrefModuleId {
  return typeof value === 'string' && (PREF_MODULE_IDS as readonly string[]).includes(value)
}

export function sanitizeModules(value: unknown, fallback: Partial<ModulePrefs> = DEFAULT_MODULES): ModulePrefs {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  return modulePrefs(id => (typeof raw[id] === 'boolean' ? (raw[id] as boolean) : (fallback[id] ?? DEFAULT_MODULES[id])))
}

interface ModulePrefSource {
  modules?: Partial<ModulePrefs>
}

export function isModuleEnabled(prefs: ModulePrefSource | undefined, id: PrefModuleId): boolean {
  return prefs?.modules?.[id] === true
}

export function resolvedModules(prefs: ModulePrefSource | undefined): ModulePrefs {
  return modulePrefs(id => isModuleEnabled(prefs, id))
}

export function withModuleEnabled(prefs: ModulePrefSource | undefined, id: PrefModuleId, enabled: boolean): { modules: ModulePrefs } {
  return { modules: { ...resolvedModules(prefs), [id]: enabled } }
}
