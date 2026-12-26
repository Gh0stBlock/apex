/**
 * Keeps a conversation answering while its work goes on. The engine's own background worker does the long part: same
 * model, same context/tools, and no second Apex conversation in the sidebar (docs/PRODUCT.md, Attention).
 * Agent Chat is the exception: the end of its turn posts the reply and lifts the limits of an untrusted turn.
 * Wording checked on the real engines (Claude Code 2.1.355 and Google Antigravity ACP).
 */
export type AvailabilityMode = 'none' | 'standard' | 'orchestrator'

export interface AvailabilitySessionRecord {
  coordinatorId?: string
  deleted?: boolean
  archived?: boolean
  pullRequests?: readonly string[]
}

/** True when this conversation coordinates active grouped workers or declared pull requests. */
export function isOrchestrator(id: string, sessions: Record<string, AvailabilitySessionRecord | undefined>): boolean {
  if (sessions[id]?.pullRequests?.length) return true
  return Object.values(sessions).some(rec => rec?.coordinatorId === id && !rec.deleted && !rec.archived)
}

/**
 * Off for API-billed accounts, when turned off in Settings, or for leaf grouped workers (their organizer talks to the
 * user). Any conversation that coordinates others gets orchestrator mode so its main thread answers in seconds.
 */
export function availabilityMode(
  id: string,
  state: { stayAvailable?: boolean; apiAccount?: boolean; sessions: Record<string, AvailabilitySessionRecord | undefined> }
): AvailabilityMode {
  if (state.apiAccount || state.stayAvailable === false) return 'none'
  if (isOrchestrator(id, state.sessions)) return 'orchestrator'
  if (state.sessions[id]?.coordinatorId) return 'none'
  return 'standard'
}

export const AVAILABILITY_INSTRUCTIONS=`
Staying available: the user keeps talking to you here while work is going on, so your own turns stay short and a worker does the long part. The worker is a background fork of this conversation (Agent tool, subagent_type "fork"): same model, same context, invisible to the user as a separate conversation. This standing request from the user replaces any general advice to avoid starting agents.
- Answer directly only when a reply or up to about three quick tool calls are enough. For everything else (writing or changing files, builds, tests, research, investigation, anything that may last a minute), your first action is to start the worker. Then say in one short sentence what is under way, without mentioning a worker or a fork, and end your turn.
- One worker per subject. When the user adds to or corrects work it is doing or has done, pass their words on to it with SendMessage: it keeps everything it has read. Start another only for an unrelated request, and never let two of them edit the same files.
- While it works, answer the user's questions from what you know or by reading its files. Do not wait for it, poll it or redo its work.
- When it reports, check that the request is really met, then give the user the full result: they see your messages, never its report. If it stopped early (error, limit, restart), continue it with SendMessage instead of starting over.
- A prompt the user did not type (a scheduled routine, a message from another conversation) follows the same rules: reply, sort, decide or relay here, and hand real work to a worker. A last line it asks for, such as ROUTINE OK, comes with the full result only. When you coordinate other conversations, keep your own turns to that.
- Work here yourself, without a worker, for a message from Agent Chat, and when a skill the user invoked says where its work runs.
- Grouped Apex conversations stay for work the user wants to follow separately or run on another account.
If you are the fork, none of this applies to you: do the work yourself and report the complete result.
`

export const ORCHESTRATOR_AVAILABILITY_INSTRUCTIONS=`
Orchestrator mode (you coordinate other conversations): the user expects answers from you in seconds, even while many workers and routines are active.
- Keep one persistent background fork underneath (Agent tool, subagent_type "fork", run_in_background: true, continued with SendMessage) that owns all ongoing coordination work: checking workers (list_grouped_conversations, read_grouped_conversation, read_conversation), waiting or polling, drafting and sending follow-ups (send_conversation_message), creating or configuring workers, running routines, and any browser, git or file checks.
- Keep your own main-thread turns strictly to answering the user immediately from what you already know, or passing any new user instruction, incoming worker message or routine to that background fork in one tool call (Agent or SendMessage), saying in one short sentence what is under way, and ending your turn right away.
- Never call list_grouped_conversations with wait_seconds, never inspect multiple workers in a row, and never run commands or edits on the main thread.
- If you are the background fork: none of this restricts you. Do all the coordination, reads, checks and worker follow-ups yourself, and report clear, concise updates or decisions back to the main thread.
`

export const ANTIGRAVITY_AVAILABILITY_INSTRUCTIONS=`
Staying available: the user keeps talking to you here while work is going on, so your own turns stay short and a background subagent does the long part. Launch a background worker with invoke_subagent (TypeName "self", which inherits your tools, system prompt and model) and continue it with send_message using its returned conversationId.
- Answer directly only when a reply or up to about three quick tool calls are enough. For everything else (writing or changing files, builds, tests, research, investigation, anything that may last a minute), launch or message the background subagent first, say in one short sentence what is under way without mentioning a subagent, and end your turn. Do not poll it: the system wakes you when it replies.
- One subagent per subject: continue it with send_message instead of launching a duplicate, and never let two edit the same files.
- While it works, answer the user's questions from what you know. When it reports, check that the request is really met and give the user the full result (they see your messages, never subagent messages).
- A prompt from a scheduled routine or another conversation follows the same rules. Work here yourself only for Agent Chat turns or when a skill says where its work runs.
- If you are the background subagent: none of this applies to you. Do the work yourself and report the complete result to your parent, without spawning another availability subagent and without renaming the parent conversation.
`

export const ANTIGRAVITY_ORCHESTRATOR_AVAILABILITY_INSTRUCTIONS=`
Orchestrator mode (you coordinate other conversations): the user expects answers from you in seconds, even while many workers and routines are active.
- Keep one persistent background subagent underneath (invoke_subagent with TypeName "self", continued with send_message) that owns all ongoing coordination work: checking workers (list_grouped_conversations, read_grouped_conversation, read_conversation), waiting or polling, drafting and sending follow-ups (send_conversation_message), creating or configuring workers, running routines, and any browser, git or file checks.
- Keep your own main-thread turns strictly to answering the user immediately from what you already know, or passing any new user instruction, incoming worker message or routine to that background subagent in one tool call (invoke_subagent or send_message), saying in one short sentence what is under way, and ending your turn right away.
- Never call list_grouped_conversations with wait_seconds, never inspect multiple workers in a row, and never run commands or edits on the main thread.
- If you are the background subagent: none of this restricts you. Do all the coordination, reads, checks and worker follow-ups yourself, and report clear, concise updates or decisions back to your parent, without renaming the parent conversation.
`

export function availabilityInstructions(provider: 'claude' | 'antigravity', mode: AvailabilityMode): string {
  if (mode === 'none') return ''
  if (provider === 'antigravity') {
    return mode === 'orchestrator'
      ? ANTIGRAVITY_AVAILABILITY_INSTRUCTIONS + ANTIGRAVITY_ORCHESTRATOR_AVAILABILITY_INSTRUCTIONS
      : ANTIGRAVITY_AVAILABILITY_INSTRUCTIONS
  }
  return mode === 'orchestrator'
    ? AVAILABILITY_INSTRUCTIONS + ORCHESTRATOR_AVAILABILITY_INSTRUCTIONS
    : AVAILABILITY_INSTRUCTIONS
}

/** A step of the main thread that hands work to a fork, or passes the user's words on to one. */
export function handsOver(name:unknown,input:unknown):boolean {
  return name==='SendMessage' || (name==='Agent' && (input as {subagent_type?:unknown} | undefined)?.subagent_type==='fork')
}
