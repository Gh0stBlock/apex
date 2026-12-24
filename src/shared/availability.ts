/**
 * Keeps a conversation answering while its work goes on. The engine's own background fork does the long part: same
 * model, same context, and no second Apex conversation in the sidebar (docs/PRODUCT.md, Attention).
 * Agent Chat is the exception: the end of its turn posts the reply and lifts the limits of an untrusted turn.
 * Wording checked on the real engine (Claude Code 2.1.355).
 */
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

/** A step of the main thread that hands work to a fork, or passes the user's words on to one. */
export function handsOver(name:unknown,input:unknown):boolean {
  return name==='SendMessage' || (name==='Agent' && (input as {subagent_type?:unknown} | undefined)?.subagent_type==='fork')
}
