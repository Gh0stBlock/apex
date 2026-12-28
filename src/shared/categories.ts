/** Stable ids, independent of language. Classification only uses catalog title and cwd. */
export const CONVERSATION_CATEGORIES = ['dev', 'marketing', 'operation', 'productivite', 'autre'] as const
type ConversationCategory = (typeof CONVERSATION_CATEGORIES)[number]
export type CustomFolderId=`folder:${string}`
export type ConversationFolderId=ConversationCategory|CustomFolderId
export interface ConversationFolder {id:CustomFolderId;name:string}
export type CollapsedCategories = Partial<Record<ConversationFolderId, boolean>>

export const CATEGORY_LABELS: Record<ConversationCategory, string> = {
  dev: 'Dev', marketing: 'Marketing', operation: 'Operation', productivite: 'Productivité', autre: 'Autre'
}

export function isConversationCategory(value: unknown): value is ConversationCategory {
  return typeof value === 'string' && CONVERSATION_CATEGORIES.some((id) => id === value)
}
export function isCustomFolderId(value:unknown):value is CustomFolderId {return typeof value==='string' && /^folder:[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(value)}
export function isConversationFolder(value:unknown,folders:readonly ConversationFolder[]=[]):value is ConversationFolderId {return isConversationCategory(value) || isCustomFolderId(value) && folders.some(folder=>folder.id===value)}
export function conversationFolderName(value:unknown):string {
  if(typeof value!=='string' || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value))throw Error('Nom de dossier invalide.')
  const name=value.trim().replace(/\s+/g,' ').replace(/\u2014/g,'-')
  if(!name || name.length>64)throw Error('Choisis un nom de dossier de 1 à 64 caractères.')
  return name
}
export const folderNameKey=(name:string)=>name.normalize('NFD').replace(/\p{Diacritic}/gu,'').toLowerCase()
export function savedConversationFolders(value:unknown):ConversationFolder[] {
  if(!Array.isArray(value))return []
  const folders:ConversationFolder[]=[],ids=new Set<string>(),names=new Set(Object.values(CATEGORY_LABELS).map(folderNameKey))
  for(const entry of value.slice(0,200)) {
    if(folders.length>=50)break
    if(!entry || typeof entry!=='object' || !isCustomFolderId(entry.id) || ids.has(entry.id))continue
    try {
      const name=conversationFolderName(entry.name),key=folderNameKey(name)
      if(names.has(key))continue
      folders.push({id:entry.id,name});ids.add(entry.id);names.add(key)
    }catch{ /* Invalid stored entries do not hide valid conversations. */ }
  }
  return folders
}
export function conversationFolders(folders:readonly ConversationFolder[]=[]):{id:ConversationFolderId;name:string}[] {return [...CONVERSATION_CATEGORIES.map(id=>({id,name:CATEGORY_LABELS[id]})),...folders]}
export function conversationFolderLabel(id:ConversationFolderId,folders:readonly ConversationFolder[]=[]):string {return isConversationCategory(id)?CATEGORY_LABELS[id]:folders.find(folder=>folder.id===id)?.name ?? 'Dossier'}

/** Null is the explicit IPC reset. Invalid patches must not erase a manual choice. */
export function categoryPatch(value: unknown,folders:readonly ConversationFolder[]=[]): { categoryOverride?: ConversationFolderId | null } {
  return value === null || isConversationFolder(value,folders) ? { categoryOverride: value } : {}
}

// A one-argument call retains the legacy four-category projection used by mobile clients.
export function sanitizeCollapsedCategories(value:unknown):Partial<Record<ConversationCategory,boolean>>
export function sanitizeCollapsedCategories(value:unknown,folders:readonly ConversationFolder[]|undefined):CollapsedCategories
export function sanitizeCollapsedCategories(value: unknown,folders:readonly ConversationFolder[]=[]): CollapsedCategories {
  const out: CollapsedCategories = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  const record = value as Record<string, unknown>
  for (const {id} of conversationFolders(folders)) {
    if (Object.hasOwn(record, id) && typeof record[id] === 'boolean') out[id] = record[id]
  }
  return out
}

const DEV_CWD = /(?:^|\/)(?:code|repos?|projects?|src|packages|services|webapp|backend|frontend|mobile)(?:\/|$)/
const TECHNICAL = /\b(?:bug|debug|code|dev|developpement|development|implement(?:ation|er)?|refactor|fix|frontend|backend|api|sdk|react|typescript|tests?|deploy|deploiement|repository|repo|pull request|worktree|smart contract)\b/
const MARKETING_CWD = /(?:^|\/)(?:marketing|brand-kit|banners|flyers|social|campaigns?|videos?)(?:\/|$)/
const MARKETING = /\b(?:marketing|flyers?|visuels?|brand(?:ing|[ -]?kit)?|charte graphique|direction artistique|identite visuelle|creation de contenu|content creation|copywriting|social media|reseaux sociaux|build in public|teasers?|affiches?|carrousels?|carousels?|infographies?|miniatures?|thumbnails?|bannieres?|banners?|videos?|script video|titres? video|montage video|quote tweets?|posts?\s+x|pour\s+x|tiktok|instagram|youtube|linkedin|campagnes?\s+(?:x|twitter|social|marketing|pub|video|contenu))\b|\b(?:review|revue|rediger|ecrire|corriger|ameliorer|preparer|brouillon|draft|publier|poster|annonce|promo|lancement|listing|algo|portee)[^\n]*\b(?:tweets?|threads?|posts?\s+x)\b|\b(?:tweets?|threads?)\b[^\n]*\b(?:review|revue|algo|annonce|post|lancement|listing|promo|x|twitter)\b/
const NON_MARKETING_TECH = /\b(?:bug|debug|code|dev|developpement|development|implement(?:ation|er)?|refactor|fix|frontend|backend|api|sdk|react|typescript|tests?|deploy|deploiement|repository|repo|pull request|worktree|smart contract|audit|spec|specs|pr\s*#?\d+|ship|merge|relecture|polish ui|skin|broadcast|wallet|oauth|login|connexion|export csv|safari|onglet|pipeline|serveur|funnel|retention|analytics|stats|claim|workflow)\b/
const OPERATIONS = /\b(?:operations?|deliverables?|livrables?|administrati\w*|factures?|invoices?|comptabilite|accounting|emails?|e-mails?|courriels?|rediger|draft|communication|communiquer|slacks?|notion|sentry|gmail|triage|reunion|meeting|compte rendu|comptes rendus|follow[ -]?up|relance|planning|roadmap|presentation|pitch|fundrais\w*|levee de fonds|investors?|investisseurs?|onboarding|recrutement|recruiting|contrats?|contracts?|weekly update|status update|rapport|lancement|launch|outreach|partenariats?)\b/
const SOFTWARE = /\b(?:webapps?|websites?|landing pages?|sites? web|sites? vitrines?|applications? mobiles?|apps? mobiles?|applications? mac|apps? mac|mac apps?|desktop apps?)\b/
const BUILD = /\b(?:creer|cree|creez|creation|construire|construis|developper|developpe|developpement|coder|faire|fais|build|building|create|creating|develop|implement|refaire|refactor)\b/
const ARTIFACT = /\b(?:apps?|applis?|applications?|sites?|outils?|scripts?|widgets?|plugins?|extensions?|logiciels?)\b/
const PLATFORM = /\b(?:ios|macos|android|swiftui|electron|flutter|react native|xcode)\b/

// Classified once per title and folder: sorting a long list again asks for thousands of unchanged ones.
const classified = new WeakMap<object, { cwd: string; title: string; category: ConversationCategory }>()
export function automaticCategory(session: { cwd: string; title: string }): ConversationCategory {
  const known = classified.get(session)
  if (known && known.cwd === session.cwd && known.title === session.title) return known.category
  const category = classify(session)
  classified.set(session, { cwd: session.cwd, title: session.title, category })
  return category
}
function classify(session: { cwd: string; title: string }): ConversationCategory {
  const normalize = (text: string): string => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  const cwd = normalize(session.cwd).replace(/\\/g, '/')
  const title = normalize(session.title)
  const software = SOFTWARE.test(title) || (BUILD.test(title) && ARTIFACT.test(title)) || (PLATFORM.test(title) && (ARTIFACT.test(title) || BUILD.test(title) || TECHNICAL.test(title)))
  if (MARKETING_CWD.test(cwd) || (MARKETING.test(title) && !NON_MARKETING_TECH.test(title) && !TECHNICAL.test(title) && !software)) return 'marketing'
  if (DEV_CWD.test(cwd)) return 'dev'
  if (software) return 'productivite'
  if (TECHNICAL.test(title)) return 'dev'
  if (OPERATIONS.test(title)) return 'operation'
  return 'autre'
}

export function conversationCategory(session: { cwd: string; title: string; categoryOverride?: unknown }): ConversationCategory {
  return isConversationCategory(session.categoryOverride) ? session.categoryOverride : automaticCategory(session)
}
/** Mac folders are explicit navigation. Legacy/mobile category projections retain the four built-ins. */
export function conversationFolder(session:{cwd:string;title:string;categoryOverride?:unknown},folders:readonly ConversationFolder[]=[]):ConversationFolderId {
  return isConversationFolder(session.categoryOverride,folders)?session.categoryOverride:automaticCategory(session)
}

export function newConversationCategory(explicit:ConversationFolderId | undefined,active?:{cwd:string;title:string;categoryOverride?:unknown},folders:readonly ConversationFolder[]=[]):ConversationFolderId | undefined {
  // Inherit a real saved placement, not the previous task's computed category as a new manual override.
  return explicit!==undefined?(isConversationFolder(explicit,folders)?explicit:undefined):active && isConversationFolder(active.categoryOverride,folders)?active.categoryOverride:undefined
}

/** Keep the pinned section distinct; empty categories remain usable as drop targets. */
export function categoryGroups<T extends { cwd: string; title: string; pinned: boolean; lastActivityAt: number; categoryOverride?: unknown }>(sessions: T[],folders:readonly ConversationFolder[]=[]) {
  const sorted = sessions.slice().sort((a, b) => b.lastActivityAt - a.lastActivityAt)
  const pinned: T[] = []
  const categories = conversationFolders(folders).map(({id,name}) => ({ id,name,sessions: [] as T[] }))
  const byCategory = new Map(categories.map((g) => [g.id, g.sessions]))
  for (const session of sorted) {
    if (session.pinned) pinned.push(session)
    else byCategory.get(conversationFolder(session,folders))!.push(session)
  }
  return { pinned, categories }
}

export function categoryExpanded(collapsed: boolean | undefined, search: string): boolean {
  return !!search.trim() || !collapsed
}
