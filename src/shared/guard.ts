// Connector actions that reach other people or shared data. Even in "No approvals" mode,
// Apex makes claude ask before these (an `ask` rule wins over bypass mode: checked on CLI 2.1.280).
// Reading, searching, drafting and creating Notion pages stay free.
// User-requested Slack message sends/scheduling are also exempted from this extra confirmation.

const P = (server: string, tools: string[]): string[] => tools.map((t) => `mcp__claude_ai_${server}__${t}`)

export const GUARDED_GROUPS: { label: string; labelEn: string; rules: string[] }[] = [
  {
    label: 'Gmail : envoyer, répondre, transférer, mettre à la corbeille',
    labelEn: 'Gmail: send, reply, forward, trash',
    rules: P('Gmail', ['send_message', 'reply', 'forward', 'trash_thread', 'trash_message', 'delete_label'])
  },
  {
    label: 'Slack : créer un canal, modifier canvas et listes',
    labelEn: 'Slack: create channels, edit canvases and lists',
    rules: P('Slack', [
      'slack_create_conversation',
      'slack_create_canvas',
      'slack_update_canvas',
      'slack_create_list',
      'slack_update_list',
      'slack_add_list_record',
      'slack_update_list_record'
    ])
  },
  {
    label: 'Notion : supprimer des pages, bases ou commentaires',
    labelEn: 'Notion: delete pages, databases and comments',
    rules: P('Notion', ['notion-delete-pages', 'notion-delete-databases', 'notion-delete-comment'])
  },
  {
    label: 'Google Drive : partager, mettre à la corbeille',
    labelEn: 'Google Drive: share and trash',
    rules: P('Google_Drive', ['share_file', 'trash_file'])
  },
  {
    label: 'Google Agenda : supprimer des événements',
    labelEn: 'Google Calendar: delete events',
    rules: P('Google_Calendar', ['delete_event'])
  }
]

export const GUARDED_RULES: string[] = GUARDED_GROUPS.flatMap((g) => g.rules)

// Matching is case-insensitive, treats "-" and "_" alike, and accepts any MCP server name in both the
// `mcp__<server>__<tool>` and the flattened `mcp_<server>_<tool>` forms. A generic action name (send_message,
// share_file) only counts on a flattened name when the server part names that connector, so Slack's exempt
// slack_send_message never reads as Gmail's send_message.
const norm = (value: string) => value.toLowerCase().replace(/-/g, '_')
const SERVER_KEYS: [string, string[]][] = [['gmail', ['gmail', 'mail']], ['slack', ['slack']], ['notion', ['notion']], ['google_drive', ['drive']], ['google_calendar', ['calendar']]]
const keysOf = (rule: string) => SERVER_KEYS.find(([server]) => norm(rule).startsWith(`mcp__claude_ai_${server}__`))?.[1] ?? []
const actions = new Map<string, string[]>()
for (const rule of GUARDED_RULES) {
  const action = norm(rule.replace(/^mcp__claude_ai_[A-Za-z0-9_]+?__/, ''))
  actions.set(action, [...(actions.get(action) ?? []), ...keysOf(rule)])
}

export function isGuardedTool(toolName: string): boolean {
  if (!toolName || typeof toolName !== 'string') {
    return false
  }
  const name = norm(toolName.trim())
  const tail = name.split(/[:/]/).at(-1) ?? ''
  if (actions.has(name) || actions.has(tail)) {
    return true
  }
  const double = /^mcp__.+?__(.+)$/.exec(tail)
  if (double && actions.has(double[1].split('__').at(-1)!)) {
    return true
  }
  const flat = /^mcp_(.+)$/.exec(tail)?.[1]
  if (!flat) {
    return false
  }
  for (const [action, keys] of actions) {
    if (!flat.endsWith(`_${action}`)) continue
    const server = flat.slice(0, -action.length - 1)
    if (keys.some(key => server.includes(key) || action.startsWith(`${key}_`))) {
      return true
    }
  }
  return false
}
