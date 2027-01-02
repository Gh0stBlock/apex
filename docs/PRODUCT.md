# Product principles

What Apex is for, and the rules a change must not break. Each one names the file that holds it: read that file
before changing the behaviour. How it should look is in [DESIGN.md](DESIGN.md), what it protects against is in
[THREAT-MODEL.md](THREAT-MODEL.md).

Apex is one list of conversations over the official engines (Claude Code, Codex, Antigravity, Grok) and several accounts,
on the user's own Mac. The user runs many agents at once: their attention is the scarce resource, not screen space.

## Attention

- **Only call the user for what needs them.** By default a notification means: a question or an approval, a decision,
  an error nobody else handles, or the end of something they asked for themselves. Agents waking each other stay in
  the sidebar (`src/main/conversationAlerts.ts`).
- **An agent can ask for a decision.** A reply that opens or ends with `[ATTENTION] <what to decide>` notifies as a
  decision, even from a grouped conversation (`src/main/notificationText.ts`).
- **A conversation stays available while it works.** Long work goes to a background fork/subagent of the same conversation (same
  model, same context/tools), so the user gets a quick answer and nothing is added to the sidebar; grouped conversations stay
  for work the user wants to see separately (`src/shared/availability.ts`). Conversations that coordinate others (on both Claude
  and Google Antigravity) keep one persistent background worker underneath for all worker check-ins, relays and routines so
  their main thread answers the user in seconds. Agent Chat
  is the exception: the end of its turn posts the reply and lifts the limits of an untrusted turn. A message typed
  during a long command, a local tool or a web page does not wait for its end, and work comes before speed: where the
  engine could drop a call, the message waits (`letThrough` and `passCalls` in `src/main/sessions.ts`).
- **Say what is asked, where the user is.** The Activity panel shows the actual question and answers it in place; a
  count that sends the user hunting for the conversation is not enough (`src/renderer/src/components/ActivityPanel.tsx`).
- **The iPhone rings only when the Mac is not in use** (`src/main/macPresence.ts`).
- **Never take the focus.** Background work, updates and agents do not raise a window or move the selection. Only a
  user's click or link does.

## Work is never lost, and never done twice

- **A message whose delivery is unknown is not sent again.** It is shown as unconfirmed and the user decides
  (`src/main/recovery.ts`, `src/main/engines.ts`).
- **An interrupted conversation can always be resumed**, after a crash, an update or a quota pause
  (`src/main/recovery.ts`, `src/main/limitManager.ts`).
- **Retries carry the same request id**, so a lost answer never creates a second worker, message or change
  (`src/shared/orchestration.ts`).
- **Stop means stop**: the current reply, and on request the background work too (`src/main/engines.ts`).

## The user's money and accounts

- **No silent spending.** Moving to an account billed by use, or turning on fast mode, needs the user's own
  confirmation when an agent asks for it (`src/main/orchestration.ts`).
- **Subscriptions only, by itself.** An exhausted account hands over to another subscription the user allowed, or waits
  for its reset. It never moves to an account billed by use on its own (`src/main/engines.ts`,
  `src/main/limitManager.ts`).
- **Report what the provider reports.** A quota that is unknown is shown as unknown, never as zero or full.

## Many agents

- **Groups over projects.** An organizer and its workers form one row the user can fold. The organizer reports for the
  group, so its workers stay quiet (`src/shared/coordination.ts`).
- **A worker never has more rights than the conversation that started it** (`src/shared/accountModels.ts`).
- **Agents may arrange the sidebar, not decide for the user**: no approval, permission or question is ever answered on
  their behalf (`src/main/orchestration.ts`).

## Scope

- **Drive the official engines, do not replace them.** A capability an engine already has is exposed, not rebuilt.
- **New features are optional modules, off by default** when most users do not need them
  (`src/shared/modules.ts`).
- **The installed app stays usable while it is being worked on.** Checks that open windows run on a build machine
  (`scripts/smoke.cjs`), never on the Mac in use.
