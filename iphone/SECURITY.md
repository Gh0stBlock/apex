# Apex for iPhone: security specification

Normative: the code follows this file; any deviation is a bug or requires changing this file first.
Code comments refer to its sections (for example "SECURITY.md section 8"). Version markers such as
"(v3.4)" record when a rule was introduced.

Variants: the `Apex` target can pin one tailnet (`ApexTailnetSuffix`) and use push notifications; the
shared `ApexShare` target (`APEX_SHARED_BUILD`) has no notification permission, token or extension,
and accepts a QR host in any `*.ts.net` name unless a tailnet suffix is set. In both, the Mac's key
pin in the QR code and the compared six-digit code remain the trust root.

## 1. Assets, trust and threat model

Assets, by severity:

1. **Command authority on the Mac.** Prompts run agents as the user, by default without approvals.
   Any accepted text that reaches an agent (`start`, `send`, `continueOn`, an answer, a denial
   message) can lead to arbitrary commands on the Mac.
2. **Conversation content.** Anything an agent displayed, including secrets read from files.
3. **Long-term keys:** the Mac's TLS key, the iPhone's device keys, push keys, the APNs `.p8` key.

Trust:

- Apex main process on the Mac: trusted. A compromised Mac is out of scope.
- The network frontend (Electron `utilityProcess`): part of the trusted base, isolated for crash and
  resource reasons, not as a privilege sandbox.
- The Apex iOS app and the Secure Enclave, as implemented by iOS: trusted. Secure Enclave residency
  and biometric policy are guarantees of iOS, not facts the Mac can verify from a signature.
- Tailscale: a filter that reduces exposure. Never authentication.
- Every network path, including the tailnet, relays and other VPNs: untrusted.
- Apple push service: delivery only, never content.

Attackers considered: any host on the internet or LAN; any device or user on the tailnet, including
a compromised node, a subnet router or an exit node; an on-path attacker, including traffic
misrouted into another VPN using 100.64.0.0/10; local processes and browser pages on the Mac; an
attacker who photographed the pairing QR code; a thief holding the iPhone locked or unlocked;
prompt injection in model output; replay of captured requests; duplicate execution from retries;
clock changes on either side.

## 2. Mac identity and TLS

- Apex generates an ECDSA P-256 key once (`node:crypto`). The certificate for that key is issued by
  the system tool `/usr/bin/openssl req -x509` (no hand-written ASN.1), validity 825 days, renewed
  automatically with the same key. Stored in `~/Library/Application Support/Relais/remote/`
  (directory 0700, files 0600 from creation, owner and no-symlink checked at load). Outside
  the working folders. A load failure never creates a new identity silently: remote access stays off and the
  Apex window says why.
- TLS 1.3 only (`minVersion` and `maxVersion` `TLSv1.3`), no early data, 1-RTT resumption allowed.
- **Pin:** SHA-256 of the certificate's SubjectPublicKeyInfo DER (91 bytes for P-256), canonical
  unpadded base64url. The app accepts a server only if it presents exactly one certificate whose
  P-256 key hashes to the pin. It does not rely on any CA, name or expiry. A replacement pin is never
  learned from the network.
- **App Transport Security:** proven on the iPhone (iOS 27.0.1): without an ATS exception, iOS refuses
  the pinned self-signed server even after the app's own successful evaluation. One exception,
  scoped to the user's tailnet domain only: `NSExceptionDomains` > `tail0example.ts.net` (subdomains) >
  `NSExceptionAllowsInsecureHTTPLoads`. No global or wildcard exception. The client enforces: `https`
  only, TLS 1.3 minimum, the exact leaf pin, no redirects, connection by the paired MagicDNS name only.
- **Reset iPhone access** (Apex window): new key, every device revoked, pending pairings and leases
  cancelled, every socket and stream destroyed, TLS ticket keys rotated (`server.setTicketKeys`).
  The app discards every session tied to the previous pin.

## 3. Network frontend and filtering

- **Isolation:** TCP accept, Tailscale checks, TLS, HTTP parsing, limits and stream fan-out run in an
  Electron `utilityProcess`. The main process keeps all state and authority (registry, signatures,
  epoch, replay, operations, leases, approvals, validation, dispatch, projections). One message
  channel between them, bounded in messages and bytes. A frontend crash never stops conversations;
  it restarts with backoff.
- **Bind:** the Mac's own Tailscale IPv4, port 47390. Never `0.0.0.0`, `::`, loopback or LAN; never
  Tailscale Serve or Funnel. Binding limits the destination only; it does not prove Tailscale ingress.
- **Tailscale health monitor** (only while remote access is on): `tailscale status --json
  --peers=false` every 3 s (single-flight), each call with a 4 s deadline. Healthy = backend
  running, same tailnet and same own node as when access was enabled. A real answer saying not
  running or another identity/tailnet fails closed at once (refuses new connections, closes
  existing remote connections and invalidates caches). One failed or timed-out CLI call while
  healthy is tolerated for one extra poll so transient load does not drop sessions (about 13 s if
  the CLI hangs continuously); a second consecutive failure fails closed at once. A changed own
  address is rebound, keeping the TLS identity.
- **Per-connection check before TLS** (raw TCP accept, socket paused, then handed to TLS):
  `tailscale whois --json <ip>`, deadline 4 s, cached 30 s per address and only while healthy;
  failures are never cached. (v3.2) The frontend asks the core through the link (`admit` message,
  4.2 s overall including the channel) and the core runs `whois` and decides: identity and
  admission stay in the main process, and any error, timeout or malformed answer refuses the
  connection. Only the IP is queried; the answer is bound to the node by requiring that IP among the
  node's own addresses.
  Accept only if: the node is not the Mac; it belongs to the user's own Tailscale user; it has no tag;
  the address is one of that node's own addresses; and its stable node ID is that of a paired,
  non-revoked device, or a pairing session admits it (section 5, step 4), in which case only
  `hello`, `pair` and `pair/status` are reachable.
- Optional, by the user in the Tailscale admin console: a grant allowing only the iPhone to reach the
  Mac on 47390 (grants are additive: a broad allow-all rule must be removed for it to matter).
- **Limits:** (v3.3) socket inactivity 200 s while a request is answered (dictation on a busy Mac),
  `handshakeTimeout` 10 s, `headersTimeout` 10 s, `requestTimeout` 60 s,
  `maxHeaderSize` 8 KiB, `keepAliveTimeout` 65 s (idle sockets of admitted phones only),
  `connectionsCheckingInterval` 1 s, `maxConnections` 16, at most 8 concurrent requests per device.
  (v3.2) The HTTPS server never listens itself (sockets reach it after admission), so Node does not
  apply its own header and request deadlines: the frontend enforces them. Headers must arrive within
  10 s of the connection and of the first incoming byte of each kept-alive request; bodies within
  the request deadline. Request budgets (per node, large bodies, queued bytes) are reserved before
  admission is awaited and released when the request ends. Request bodies use identity
  encoding only (gzip applies to responses only). Body limits by route: pairing 4 KiB, diagnostics
  200 KiB, dictation 25 MiB, `start`/`send` with images 28 MiB, `start`/`send` text only 1 MiB,
  everything else 64 KiB.
- **Admission before large bodies:** before buffering more than 64 KiB, the frontend asks the core
  for admission with the raw headers: device and node match, `K_use` signature over the headers
  (which include the declared body digest), current epoch, timestamp window, and an in-flight
  reservation of the nonce. At most 2 large-body admissions at once and 64 MiB of queued request
  bytes in total; beyond that, `503`. The core then verifies the actual body digest.
- **Output:** per-stream queues bounded in bytes; drafts are coalesced and may be dropped (the next
  one supersedes them). A stream whose queued output exceeds 4 MiB is closed at once; the app
  reconnects and resyncs. Lines on the internal channel are not acknowledged.
- **Local processes and browsers** can reach the socket address: the protection is authentication.
  No cookies, no Basic auth, no CORS headers, no state-changing GET; requests with `Origin` or
  `Sec-Fetch-*` are refused; exactly one `Host`, equal to `<magicdns>:47390`.

## 4. Device identity

At pairing the app creates two Secure Enclave P-256 keys (`kSecAttrTokenIDSecureEnclave`), never
exportable, in the app's private Keychain access group:

| Key | Protection | Use |
|---|---|---|
| `K_use` | `WhenPasscodeSetThisDeviceOnly`, `privateKeyUsage` | Signs every request. |
| `K_sens` | `WhenPasscodeSetThisDeviceOnly`, `privateKeyUsage` + `biometryCurrentSet` | Opens command leases and signs sensitive requests. Face ID only, no passcode fallback. Face ID re-enrollment invalidates it: re-pair. |

- Public keys travel as SPKI DER (91 bytes), base64url. The Mac validates curve and point, and
  refuses a pairing whose two keys are identical.
- **Each sensitive use:** freeze what is approved and show it; create a fresh `LAContext` (no reuse);
  `evaluateAccessControl(.useKeySign)`; obtain the `K_sens` reference bound to that context; take the
  timestamp; sign once; then invalidate the context and drop the reference. A callback belonging to
  an earlier foreground generation of the app is ignored. Proven necessary on the iPhone: a
  timestamp taken before Face ID fails the 60 s window.
- **Simulator** builds use a separately named software-key test mode and a separate test server
  identity. A production build never falls back to software keys.
- A missing install marker (excluded from backup) means a reinstall: surviving Keychain items are
  discarded and a new pairing is required. Uninstalling is not revocation; revocation is on the Mac.

## 5. Pairing

1. Started only from the Apex window (Settings > iPhone > Connect an iPhone), with remote access on.
   One active pairing session and one pending confirmation at a time.
2. Session in memory only: `pid` (128 bits), `psk` (256 bits), expiry 10 minutes.
3. QR shown in the Apex window only, at most 512 bytes:
   `apex-pair:1?d=<magicdns>&p=<port>&k=<pin>&i=<pid>&s=<psk>` (binary fields canonical unpadded
   base64url, exact lengths; unknown or duplicate fields refused). Rendered without interpolation
   with a quiet zone. Hidden on use, expiry, refusal or window close. Never logged or written.
4. While the session is open, an eligible new node (the user's user, untagged, own address) may reach
   `hello`, `pair` and `pair/status` only. Once a candidate is frozen, only the candidate's node
   keeps access: during confirmation, `hello`, identical-body `pair` retries and the signed
   `pair/status`; after the decision, for its 10-minute retention, `hello` and `pair/status` only.
   Decisions are kept per `pid`, apart from the current session: starting a new pairing or closing
   the panel never erases them (closing the panel with a frozen candidate records a refusal). The app scans the QR with its own scanner (no URL scheme,
   no universal link) and calls `GET /v1/hello` over the pinned TLS to learn the epoch and its clock
   offset.
5. The app creates `K_use` and `K_sens` (Face ID) and sends `POST /v1/pair`, body
   `{v, pid, name, kUse, kSens, nonce}` (name at most 64 characters, single line, no control or
   bidirectional formatting characters), headers:
   - `X-Apex-Pair-Mac`: HMAC-SHA256(psk, `"APEX-PAIR-1\n" + sha256hex(body)`)
   - `X-Apex-Pair-Sig-Use`, `X-Apex-Pair-Sig-Sens`: each key signs the same string.
   No timestamp check: freshness comes from the session expiry.
6. The Mac checks the HMAC in constant time (an invalid HMAC is rate limited per address and does not
   consume the session), then both signatures and the key rules. On success it **freezes this exact
   body and the caller's Tailscale node ID** as the only candidate (a different later body is
   refused; an identical retry gets the same answer), computes `H = sha256hex(body)`, draws `nMac`
   (128 bits) and returns `{pid, H, nMac}`.
7. The app checks that `H` is the hash of what it sent. Both sides compute
   `SAS = zeroPad6( bigEndianInteger( HMAC-SHA256(psk, "APEX-SAS-1\n" + pin + "\n" + pid + "\n" + H + "\n" + nMac) ) mod 1000000 )`
   with `pin`, `pid`, `nMac` in canonical unpadded base64url and `H` in lowercase hex. The app shows
   it; the Apex window shows "Allow iPhone '<name>'? Code 123 456" with Allow and Refuse; never
   automatic; refused after 2 minutes. One candidate and one comparison per session.
8. The app polls `GET /v1/pair/status?i=<pid>`, signed as in section 6 with prefix
   `APEX-PAIR-STATUS-1` and `pid` in the device-id position, verified with the frozen `K_use`. The
   decision is kept 10 minutes for status queries. Allowed: `{deviceId, pid, H}`; the app stores the
   pairing only after checking them. The Mac records the device with the frozen node ID, the pin it
   was paired under, a macOS notification and an audit entry. If the same node already had a
   registration, that older registration is revoked. Refused, expired or window closed: the session
   ends; only a new local action starts another.
9. A photographed QR allows a failed or blocked pairing attempt (availability), never a paired
   attacker as long as the user compares the code.

## 6. Authenticated requests

Headers on every request after pairing, each exactly once (raw occurrences are checked, and
preserved across the frontend-to-core channel):

```
X-Apex-Device       device id (128 bits, base64url)
X-Apex-Epoch        server epoch (128 bits, base64url), from /v1/hello
X-Apex-Time         unix milliseconds, decimal, at most 13 digits
X-Apex-Nonce        128 bits, canonical unpadded base64url (22 chars)
X-Apex-Body-SHA256  lowercase hex SHA-256 of the exact body bytes (empty body included)
X-Apex-Sig          DER ECDSA-SHA256 by K_use, base64url
X-Apex-Sig-Sens     same by K_sens (sensitive requests and lease opening only)
```

Signed string (UTF-8, `\n` between fields, no trailing newline); the sensitive signature uses the
same fields with prefix `APEX-SENS-1`:

```
APEX-REQ-1
<pin of the Mac>
<epoch>
<device id>
<METHOD>
<raw request target exactly as sent (Node req.url, before any decoding)>
<body sha256 hex>
<time>
<nonce>
```

- One URL serializer in the app. The Mac refuses duplicate or unknown query parameters, malformed
  escapes, dot segments, encoded slashes and backslashes. Query values are decoded once. Each route
  has one fixed parser; no unsigned header selects a parser or behaviour.
- Signature: `.ecdsaSignatureMessageX962SHA256` on iOS; Node
  `crypto.verify('sha256', message, { key, dsaEncoding: 'der' }, sig)` (proven on the iPhone).
- **Epoch:** random 128 bits, rotated at each server start, whenever replay or operation state is
  initialized or lost, and whenever wall-clock progression differs from monotonic progression by
  more than 5 s (checked before accepting each request). Rotation also ends every lease. A valid
  signature with another epoch gets `401 {"error":"epoch"}`; the app re-reads `/v1/hello`.

Verification order in the core; any failure is `401 {"error":"unauthorized"}` without detail, and
nothing executes:

1. Clock discontinuity check (may rotate the epoch first).
2. Headers well formed and single; device known, not revoked, registered under the current pin, and
   its node ID equals the connection's node.
3. Declared body digest equals the actual body digest (after admission for large bodies).
4. `X-Apex-Sig` valid for `K_use`.
5. Epoch current (else `epoch` error). Time within ±60 s (else `401 {"error":"clock","serverTime"}`;
   the app corrects its offset and retries with a fresh nonce).
6. Atomic reservation of `(device, nonce)`, kept 5 minutes on a monotonic clock. A full cache refuses
   new requests (`503`); live entries are never evicted.
7. Route and method on the allowlist, body valid (section 8). Lease and sensitivity rules
   (section 7): `X-Apex-Sig-Sens` valid for `K_sens` when required.
8. Revocation, access switch, lease and conversation state re-checked immediately before dispatch.

**Operations (idempotency).** Every mutation (`start`, `send`, `continueOn`, `respond`, `update`,
`interrupt`, `lease`) carries `operationId` (128 bits) and `issuedEpoch` (must equal the current
epoch) in its signed body. After steps 1 to 6 (device, signature, body digest, epoch, time, fresh
nonce), the core looks the operation up first: an existing operation with the same binding (method,
target, body digest) returns its stored result, or `409 {"error":"in_progress"}` while it runs,
without requiring a live lease or an unconsumed approval, and is never dispatched again; a
different binding is refused. Only a new operation goes through step 7 (lease, sensitivity,
approval state), is then reserved atomically and dispatched. Reservations live for the epoch and are
never evicted. The table holds 20,000 operations; at 90 % the core renews the epoch in a controlled
way: it pauses new dispatches, lets admitted ones settle, rotates the epoch and resets replay and
operation state, without restarting any engine (the unknown-outcome rule below applies). The app
persists each pending `start` and `send` (exact body bytes, `operationId`, epoch) before sending it,
and refuses to send when that record cannot be written. After a lost answer it retries with the
same bytes and `operationId` within the same epoch only; if the epoch changed, the outcome is
"unknown", shown as such, and reconciled from the conversation state before any new explicit action.
There is no promise of exactly-once execution inside the agent process.

(v3.2) **Outcome classes in the app.** An answer from the Mac's checks (lease, sensitivity, held,
validation and the like) means nothing ran: the draft comes back and a new attempt is a new
operation. On a resend, state refusals given before the operation lookup (revoked, clock, access
off, rate limit) prove nothing and keep the outcome "unknown". No answer (network, epoch change,
`busy`) is "unknown": "Vérifier" resends the same bytes. `in_progress` is asked again with the same
bytes every 3 s for up to a minute, then "unknown". An error raised while running (`500 failed`) or
any unknown code may follow side effects: the message is kept, the conversation is loaded and shown
first, and only then can the user resend it as a new operation. An uncertain new conversation blocks
any other new conversation until the user checks it or gives it up.

(v3.2) **One-shot mutations.** `update`, `continueOn`, `respond`, `interrupt` and `lease` are not
journaled and never retried automatically: a lost answer shows an error and the state is read again.
A second explicit tap is harmless: an approval is consumed once, `continueOn` needs a live limit, a
repeated `update` patch gives the same result, and `interrupt` is idempotent in effect.

Failure counters: 10 failures within 5 minutes from one address block it for 15 minutes. Signature
failures for a known device go to the audit log; at most one macOS notification per hour about them.
Logs never contain bodies, signatures, nonces, keys or pairing secrets.

## 7. Command lease, presence, sensitivity and event stream

**Command lease.** Holding the unlocked app must not mean unlimited command authority.

- `POST /v1/lease` (body `operationId, issuedEpoch`), signed by `K_use` and a fresh `K_sens` (Face
  ID), needs no existing lease and returns a fresh `leaseId`, replacing any previous one. The app
  opens it when the user unlocks the app with Face ID (one Face ID for both).
- **Lease-gated** (body carries `leaseId`): `start`, `send`, `continueOn`, `update` (every change;
  a mode raise also needs `K_sens`), `delete` (also needs `K_sens`), `fundingDecision` (`allow` also
  needs `K_sens`), `agentChat` (`clearAttention`; `askAgent` and `reply` also need `K_sens`), every
  `respond` with `allow` (approvals, plan approvals, answers to questions), and every `respond`
  `deny` that carries a message.
- **Accepted without a lease** (`K_use` only): `hello` (unauthenticated), `bootstrap`, `events`,
  `conv`, `item`, `request`, `dirs`, `setActive`, `interrupt`, a `deny` without message (Claude
  receives the Mac's fixed refusal text, Codex a `decline`), `refresh`, `accounts:refreshUsage`,
  `stt`, `push/register`, `push/seen`, `diag`; and `lease` itself (`K_sens`).
- **Lease end:** 16 minutes without a lease heartbeat; 1 hour without a lease-gated request;
  12 hours in total; explicit release, revocation, access off or epoch rotation. The app in the
  background sends no lease heartbeat: the user can switch apps for 15 minutes and return without
  Face ID. Stale `leaseId`s are refused. Client lease ages use monotonic time too (v3.5).
- **Lease heartbeats and release** carry the `leaseId` (`setActive` with `leaseId`) and affect only
  the device's matching live lease: `foreground: true` renews it, `foreground: false` releases it. A
  `setActive` without `leaseId` updates presence only. A message naming a superseded lease cannot
  affect the current one, and no heartbeat ever creates or revives a lease. Reads and server
  heartbeats never extend a lease.
- **App side:** when the scene leaves the foreground, the app stops signing and dispatching at once,
  cancels any pending Face ID, and sends a best-effort presence-only `setActive(foreground: false)`
  (no `leaseId`: the lease is kept). Back within 15 minutes (monotonic clock, counting sleep), it
  carries on with the same lease; later, it locks and Face ID opens a new one. (v3.5) Immediately
  before each command is signed, the client checks unlocked/protected state, current pairing/client
  and foreground generation again, after any intervening network waits. Ordinary signatures require
  active. A previously approved sensitive authorization may be consumed in foreground-inactive
  while LocalAuthentication dismisses; signing disallows further UI, and network dispatch still
  waits for active (bounded to five seconds) and repeats ownership/lock checks. Cancelling a request
  already sent is an uncertain outcome, never evidence that the Mac did not run it.
- Accepted residual risk: during an open lease, a person holding the unlocked phone with Apex in the
  foreground, or reopening it within 15 minutes (including an intervening iPhone lock), can run
  commands on the Mac. This is the user's explicit v3.4 choice; sensitive actions retain fresh Face ID.
- the user's default mode is `bypassPermissions`, so the lease is in practice the gate on `start`.

**Client heartbeat and presence.** While in the foreground the app calls
`setActive {conversationId or null, foreground: true, leaseId?}` on change and every 20 s (signed),
with its current `leaseId` when it has one. A device is
present on a conversation while its last such call named it with `foreground: true` less than 60 s
ago and its event stream is open. Server stream heartbeats never renew presence. After a remote
`start`, the device is present on the new conversation. One notification function serves Claude and
Codex: a macOS notification unless a focused Mac window shows the conversation (unchanged); a push to
a device unless that device is present on it or a focused Mac window shows it. Remote presence never
enters the window table.

**Sensitive requests** (fresh Face ID and `X-Apex-Sig-Sens`, in addition to the lease), decided by
the core from its own approval records and engine state, never from a client field, whatever the
connector-guard preference says:

- allowing any tool approval except the explicit lease-only allowlist (`AskUserQuestion`, `Read`,
  `Glob`, `Grep`, `LS`, `NotebookRead`, `WebSearch`, `WebFetch`, `TodoWrite`), which neither runs
  commands nor writes files;
- allowing any Antigravity approval (ACP describes diverse actions through one tool name; only
  single `allow_once` grants may be allowed remotely, others are Mac-only);
- allowing any Claude `mcp__` approval except a read-only list (`READ_ONLY_MCP`, empty in v1;
  at least every `isGuardedTool` name is sensitive);
- allowing any Codex `CodexPatch` file approval (Mac-only: remote `allow` is refused);
- any change to a less restrictive **effective** mode, through `update` or a provider change
  (order `plan`, `default`, `acceptEdits`, `auto`, `bypassPermissions`; Codex `auto` counts as
  `default`, matching the engine's shared normalization, so a Codex `auto` conversation moving to
  Codex `acceptEdits` or Claude `auto` is a raise);
- `start` in `bypassPermissions` mode or with an effective mode less restrictive than the Mac's
  default mode;
- `delete` (removing a conversation);
- `agentChat` actions `askAgent` (waking the router) and `reply` (posting externally);
- `fundingDecision` with `behavior: 'allow'` (test-wallet funding approval, digest-bound);
- opening a lease.

**Connector guard.** Remote access can be enabled only while `prefs.guardConnectors` is on; turning
it off disables remote access. A conversation whose live Claude process was started without the
guard rules (read from the live process itself, `sessions.unguarded(id)`, never inferred from
`prefs` events) refuses remote `send`, `continueOn` and `respond` until its process restarts.

**Event stream.** `GET /v1/events?since=<seq>` (no other parameter), signed, NDJSON over the pinned
TLS. Control frames: `hello`, `heartbeat` (every 20 s), `resync` (requested `since` is too old). Closed
at once on revocation, access off, epoch rotation or unhealthy Tailscale, and after 30 minutes at
most (the app reconnects with a fresh signature and `since`). Item content and drafts only for the
conversation the device is present on. The app does not rely on a background stream; it resyncs on
activation.

## 8. Authorization: allowlist and validation

Only the routes below exist remotely; anything else is `404`. The remote layer never passes a client
object to a handler: it validates the body, then builds the handler arguments itself. Unknown fields:
`400`. Errors return a fixed code and short text, never a handler message. The core receives a
narrow interface (named functions only), never the `Engines`, `Accounts` or `Store` objects, so
everything not listed is unreachable by construction.

Common rules:

- **Conversation id:** at most 200 characters and a member of the set of ids of the current
  `engines.summaries()` (not `engines.summary(id)`, which also resolves hidden native segments);
  otherwise `404` before any handler.
- **Account id:** an entry of `accounts.list()` with `loggedIn: true`.
- **Folder:** on the wire always `~/<non-empty relative path>` (summaries, `recentFolders`, `dirs`
  output, `start.cwd`), never an absolute path; the core joins it with HOME. The only other form is
  `dirs?path=~`, which denotes the home folder as a listing root. Then: `realpath` of an
  existing directory strictly inside `realpath(HOME)`, not `HOME`, no segment starting with `.`, not
  inside `~/Library`, the Claude settings folder (`~/.claude`), Apex's data directory or the remote key directory, all
  compared as realpaths.
- **Model:** one of the target account's `models[].value` (Claude also `default` and the Mac's
  default model), at most 100 characters, `^[A-Za-z0-9][\w.\-[\]:]*$`.
- **Effort:** in the model's `efforts` when listed, else `low, medium, high, xhigh, max`.
- **Permission mode:** one of `plan, default, acceptEdits, auto, bypassPermissions`.
- **Text:** at most 100,000 characters. Prompts starting with `/` run CLI commands and skills; they
  are prompts like any other (lease-gated).
- **Images:** at most 4, each at most 5 MB decoded, strict base64, type from magic bytes (JPEG, PNG,
  GIF, WebP); the Mac sets `mediaType`. No other files in v1.
- **Per-conversation serialization:** mutations on one conversation run one at a time in the core;
  authorization state (lease, mode, switch in progress, guard) is re-checked just before submission.

`POST /v1/call/<method>` methods:

| Method | Body and rules |
|---|---|
| `start` | `operationId, issuedEpoch, leaseId, accountId, cwd, model, effort, permissionMode, text, images`, optional `category` (v3.2: built-in categories; v3.10: or the `folder:<uuid>` id of an existing Mac custom folder, membership checked against the Mac's own list; v3.12: includes `marketing` and any Mac-defined built-in category; filing only, no authority); optional `accountRouting` (`auto` only for a Claude or Google account, or `manual`). With `auto`, Apex's own engine picks the provider's account at start, exactly as for the Mac composer. The Mac creates the conversation id and returns it. Folder checked before anything is stored. |
| `send` | `operationId, issuedEpoch, leaseId, conversationId, text, images`; not deleted, not held by another process, guard rules present. |
| `interrupt` | `operationId, issuedEpoch, conversationId`. |
| `respond` | `operationId, issuedEpoch, leaseId?, conversationId, approvalId, digest, behavior, answers?, message?`. See approvals below. No `remember` in v1. |
| `update` | `operationId, issuedEpoch, leaseId, conversationId`, `confirmHandover?`, and only `accountId, accountRouting, model, effort, permissionMode`. Model checked against the target account. `accountRouting: auto` (Claude or Google only) makes the Mac resolve the target account itself with Apex's quota routing (`routeProviderAccount`, as the Mac composer); the phone's `accountId` is only a provider hint, and every check below (Face ID, handover) runs on the resolved account. Whenever Apex would hand the conversation over (`engines.ts`: another provider, or another Codex account), `confirmHandover: true` is required (the app shows that the visible context goes to that account), and only while idle or in error. |
| `continueOn` | `operationId, issuedEpoch, leaseId, conversationId, accountId, confirmHandover?`; a limit is pending (from the core's own `limit` state); target account differs from the limited one, same provider, not at its limit; no engine switch in progress; `confirmHandover: true` when it hands over; guard rule as above. |
| `setActive` | `conversationId or null, foreground, leaseId?`; presence, lease heartbeat and release only. |
| `organize` | (v3.11) `operationId, issuedEpoch, conversationId, action` and exactly the action's fields: `read` and `unread` (none), `folder` (`folder`: a built-in category or an existing Mac custom folder, by membership), `move` (`targetId`: another catalog conversation, `placement`: `before` or `after`), `group` (`organizerId`: another catalog conversation, or `null` to leave the group); (v3.12) `pin`, `unpin`, `archive`, `unarchive`, `autoFolder` (none), and `rename` (`title`: 1 to 200 characters, no control or bidi characters). Apex applies its own sidebar functions (`setConversationUnread`, folder placement, `moveConversationOrder`, `Coordination.place`, session metadata patch), which refuse a move outside one folder or group, a cycle or a deleted conversation; any refusal is reported as `organize_refused`, without detail. Serialized per conversation, idempotent by operation id; no lease, no Face ID. Grouping gives an organizer conversation no more than Apex agents' own `group_conversations` tool already can. |
| `folders` | (v3.12) `operationId, issuedEpoch, action` and exactly the action's fields: `create` (`name`: 1 to 64 characters via `conversationFolderName`), `rename` (`folderId`: existing Mac custom folder by membership, `name`), `remove` (`folderId`: existing Mac custom folder by membership), `resetOrder` (`folderId`: built-in or existing custom folder by membership, `archived`: boolean). Sidebar folder metadata only (max 50 custom folders, unique names); never touches files on disk and never deletes or stops conversations (`remove` restores affected conversations to automatic categorization). Serialized on one folder queue, idempotent by operation id; no lease, no Face ID. Errors return fixed codes (`folder_name`, `folder_exists`, `folder_limit`, `not_found`, `folder_refused`). |
| `delete` | (v3.12) `operationId, issuedEpoch, leaseId, conversationId`; lease + fresh Face ID (`K_sens`), serialized per conversation, idempotent by operation id; refuses while an engine switch is in progress (`switching`). Runs Apex's `engines.remove(id)` (stops local work and removes Apex history and inbox for that conversation) after explicit confirmation on the phone. |
| `fundingDecision` | `operationId, issuedEpoch, leaseId, conversationId, approvalId, digest, behavior` (`allow` or `deny`); when the test-wallet module is enabled (`capabilities.fundingApprovals`), decides a pending funding request bound to the SHA-256 digest of its displayed JSON. `allow` requires a fresh Face ID (`K_sens`), and the granted authorization stays valid only while the device's lease and remote access stay active. |
| `refresh` | At most once per 30 s per device, merged with a scan in progress. |
| `accounts:refreshUsage` | At most once per 60 s per device. |

**Approvals.**

- The core keeps an approval registry updated **synchronously** in the `emit` hook (never through the
  phone queue). The observer exists from Apex's start, whatever the remote switch says, and is never
  cleared when access is switched off. For each `permission` event it creates a record: `approvalId`
  (fresh, 128 bits), conversation, provider, account, the engine's request id, a reference to the
  engine's pending request object (Claude: the `pending` value while the process is usable; Codex:
  the card object the event carries, never the raw JSON-RPC message; looked up without creating
  runtimes), tool, complete input, sensitivity, expiry (10 minutes). A `permission-cleared`, a new
  `permission` with the same engine request id, a local answer on the Mac, an engine release or an
  account change revokes it.
- **Display bytes:** frozen once, at record creation: the UTF-8 JSON of the record's display object.
  `GET /v1/conv/<id>/request/<approvalId>` returns exactly those bytes, and the header
  `X-Apex-Digest` carries their SHA-256 (of the uncompressed bytes; transport gzip does not
  matter). The app hashes the bytes it received, requires equality with the header, displays the
  parse of those same bytes, and sends that digest back.
- **Codex file approvals:** the display lists every changed file (path and kind, complete, with the
  count) and the diffs. Apex keeps the raw changes of the engine item, keyed by item id, for this
  purpose. When the complete file list or any complete diff is unavailable (item missing or clipped),
  the phone may only deny; approval happens on the Mac.
- **Recovery:** the first page of a conversation (`conv/<id>` without cursor) carries a snapshot of
  its projected pending approvals and its current limit, bound to the event sequence; the app loads
  it after a `resync` or a focus change before applying later events. When a record has expired while
  its engine request is still the same pending object, loading that page issues a fresh `approvalId`
  with new display bytes, digest and expiry; an expired `approvalId` is never reactivated.
- `respond` checks, in order: the operation rule of section 6; the record is active and unexpired
  (read without consuming); lease and sensitivity rules; `digest` matches; the engine's current
  pending request for that id is the same object (`engines.pendingRequest(id, requestId) ===
  record.ref`); then it consumes the record and calls `engines.respond` in the same tick. The Mac builds the decision: `allow` without `updatedInput`, except
  `AskUserQuestion` where it is the pending input plus `answers` whose keys are exactly the pending
  question texts and values strings of at most 2,000 characters; `deny` with `message` of at most
  2,000 characters (lease-gated) or without message.

Other routes:

- `GET /v1/hello`: unauthenticated; only `{v, epoch, serverTime}`.
- `POST /v1/pair`, `GET /v1/pair/status`: section 5.
- `POST /v1/lease`: section 7.
- `GET /v1/bootstrap`: exactly `{v, epoch, seq, accounts, prefs, sessions, wallet, projects}` (v3.3:
  `projects` are `{id, name, folder?}`, never the shared notes or memories; a `projects` event carries
  the same projection) (v3.2: `wallet`
  is `{address}` of the local test wallet, an EVM address checked against `^0x[0-9a-fA-F]{40}$`, or
  null; never a key or a balance), plus `agentChat` when enabled and `capabilities`, each projected
  (section 9).
- `GET /v1/funding/<id>`: when the test-wallet module is enabled, returns pending funding approvals
  for conversation `<id>` as `{approvals: [{digest, display}]}` (no lease; read-only list).
- `GET /v1/events`: section 7.
- `GET /v1/conv/<id>?cursor=<Mac-issued>&limit=<1..100>`: pages, full-item reads and text searches
  share one budget (burst 12, refill 4 per second per device); pages cached per cursor; concurrent
  loads of one conversation coalesced.
- (v3.3) Pages (`GET /v1/conv/<id>`, first or by cursor) start at the user message that opens their
  turn, reaching back at most 340 items beyond `limit`: an answer never arrives without its question.
- (v3.3) `GET /v1/conv/<id>/image/<sha256>` (no query, no lease, own budget of 8 then 2 per second):
  an image attached to a user message of that conversation only (membership: shown in a page, or
  found in the conversation), read through Apex's content-addressed store, PNG and JPEG reduced to
  2048 px. Projected user items carry `attachments: [{id: sha256, width, height}]`, never a path or
  URL. Images are fetched only when the user taps the image label, cached Complete and excluded from
   backup (120 most recent), wiped on unpairing.
- (v3.7) `GET /v1/conv/<id>/item/<handle>/media` (no query, no lease): at most eight media/document
  descriptors derived on the Mac from that exact item's explicit Markdown links/images, inline file
  references or attached-file ids. The item handle is Mac-issued and conversation-bound. Fenced
  code/HTML and website URLs do not authorize files. Relative references resolve from the real
  conversation working folder, never a phone-supplied folder. Paths stay on the Mac.
- (v3.7) Descriptors contain an opaque 128-bit id, basename, kind, MIME type, byte size, optional image
  dimensions and availability. Ids are device/conversation-bound and invalidated on epoch reset,
  access off or revocation. A descriptor never authorizes a different file after replacement.
- (v3.7) `GET /v1/conv/<id>/media/<id>/preview` returns a bounded raster preview (at most 2048 px,
  8 MiB); `GET /v1/conv/<id>/media/<id>?offset=<n>&length=<1..1048576>` returns at most 1 MiB of
  the original file with exact offset/total headers. Query parameters are signed and validated;
  arbitrary Range headers do not select content. These reads have an independent budget of 12
  requests then 8 per second and at most two concurrent reads. They use ordinary authenticated,
  pinned TLS reads, never a command lease or `K_sens`.
- (v3.7) Media must be regular files owned by the Mac's user, inside the real home directory or
  that user's temporary directory, excluding hidden path components, Library, Claude configuration/
  memory, Apex data and remote keys. Explicit user-message attachments may use only the private copy
  returned by Apex's validated attachment-id resolver. Local file URLs cannot name another host.
  File type/magic, dimensions and size are validated; file identity/size/modification time are
  checked on each open and after reads. Symlink substitution, changed files and out-of-scope ids fail
  closed. No file is moved, changed or executed.
- (v3.7) File caps: image 32 MiB and 32 million pixels; video/audio 512 MiB; native documents 50 MiB.
  Supported extensions are a fixed image/video/audio/document allowlist. HTML, executables and
  archives are not served. Unsupported files remain unavailable, not guessed from an arbitrary URL.
- (v3.7) iPhone previews are inline, with explicit playback/open for video/audio/documents. Downloads
  use bounded chunks to Complete-protected, backup-excluded local files, with a bounded cache wiped
  on unpairing. Leaving the foreground pauses playback/cancels active downloads. No content or
  file path goes to diagnostics, external services or the notification payload.
- Tapping Save to Photos exports the original local video with its filename through PhotoKit
  using add-only access. Photos manages this copy separately from the pairing-bound cache.
- `GET /v1/conv/<id>/item/<handle>`: `handle` issued by the Mac in a page (never a raw item id).
- `GET /v1/dirs?path=`: `path` is `HOME` or passes the folder rule; lists names of real directories
  that pass the folder rule (symlinks neither followed nor listed), at most 500.
- `POST /v1/stt`: audio at most 25 MiB, allowlisted types mapped to a Mac-chosen extension, files in
  a 0700 directory removed in `finally`, fixed `execFile` arguments, `lang` in `fr, en, auto`, at most
  2 at once; text returned to the caller only, never logged. A local whisper server must require a
  per-launch secret. The engine is `<Apex data>/dictation/bin/transcribe` when the user installed one,
  else whisper.cpp in `<Apex data>/whisper`: a regular file inside its own folder, owned by the user (or
  root), not writable by others, started with fixed arguments. `<Apex data>/dictation/dictionary.json` (the
  user's words, read only, at most 512 KiB) corrects the text. Recordings a crash left behind are erased at
  the next dictation. Since build 45 the iPhone sends every dictation recording when the Mac is connected, not
  only after an on-device failure; Settings > Dictation limits it to those failures again. The recording goes to
  the paired Mac only, over the same pinned and signed link as messages.
- `POST /v1/push/register`: `{token, keyId, key}`: APNs token `^[0-9a-f]{64,200}$`, `keyId` 128 bits
  base64url, `key` exactly 32 bytes base64url; one registration per device. Re-registering the same
  `keyId` with the same key keeps its encryption count; the same `keyId` with another key is refused. `POST /v1/push/seen`: this device only.
- `POST /v1/diag`: at most 200 KiB, 400 lines of 500 characters, control characters removed.

Never reachable remotely: account management, preferences, fork, recurrences, folder dialog, Finder,
opening URLs, clipboard, wallet keys/balances/unapproved transfers (only explicit digest-bound
funding approval decisions when the test-wallet module is enabled), windows, integrated browser, and
any IPC handler added later unless this section lists it.

## 9. Data minimization

Every payload is built by projection functions working on deep copies (engine objects are never
modified). Guarantee: no private application or account metadata leaves the Mac. Conversation
content and approval inputs are sent faithfully and may contain secrets; they receive the storage
protections of section 10. Contract tests run projections on fixtures containing emails,
organization ids, profile paths and token-like strings in metadata, assert none comes out, and
assert the input objects are unchanged.

- **Account:** `id, provider, label, letter, color, loggedIn, models (value, label, efforts,
  defaultEffort), defaultModel, defaultEffort, usage (status, resetsAt, fiveHour, sevenDay,
  windows[label, utilization, resetsAt], isUsingOverage, updatedAt), needsAttention`. Never `email`,
  `orgName`, `orgId`, `accountUuid`, `configDir`, `kind`, `cloudEnvId` or the `error` text.
- **Preferences:** `defaultAccountId, defaultModel, defaultEffort, defaultMode, language`, and
  `recentFolders` filtered by the folder rule; (v3.2) `collapsedCategories` (category and custom
  folder ids to booleans), only the starting state of the phone's own folding, never written back;
  (v3.12) `systemFolders` (the Mac's built-in categories as `{id, name}` pairs, in sidebar order,
  including `marketing`); (v3.10) `customFolders` (validated `{id: folder:<uuid>, name}` pairs only,
  at most 50, names of 1 to 64 characters without control characters), with their folded state and
  `conversationOrders` keys, and `hideEmptySystemFolders`. Summaries carry `folderId` when the
  conversation sits in a custom folder; `category` stays a built-in category for older phones.
  (v3.12) Custom folders can be created, renamed, removed and have their manual order reset via
  `POST /v1/call/folders` when `capabilities.manageFolders` is true.
- **Conversation summary:** `id, provider, title, folder (relative to the home folder), accountId,
  model, effort, permissionMode, pinned, archived, category (conversationCategory()),
  lastActivityAt, status, heldElsewhere`, (v3.3) `projectId`, `unread`. Preferences also carry
  `conversationOrders` (folder key to conversation ids, at most 2,000 each). A `setActive` naming a
  conversation in the foreground marks it read, as opening it on the Mac does. `start` accepts an
  optional `projectId` that must be one of Apex's projects.
- (v3.6) Summaries may also contain `coordinatorId` (another id in the projected catalog only),
  `createdAt` (finite non-negative milliseconds), and `activity: {kind, running, attention,
  background, queued, unconfirmed}`. These are read-only navigation metadata; no background task
  descriptions, reports, paths or cloud identifiers are added. Preferences may carry
  `expandedOrganizers` (at most 200 bounded conversation ids), only as the initial expansion state.
  Background signals refresh the projected catalog; they do not publish conversation content.
  `scheduledAccountId` and `pendingConfiguration` display the next account and pending model or
  effort changes. They are read-only and grant no routing authority to the phone.
  `accountRouting` (`auto` or `manual`) shows whether Apex picks the account; bootstrap
  `capabilities.accountRouting` tells the phone the Mac accepts it on `start` and `update`.
  (v3.11) `capabilities.organize` tells the phone it may send `organize`; the manual orders it
  reads include the pins (`<view>:pinned`) and groups (`<view>:group:<id>`), already projected.
  (v3.12) `capabilities.conversationManage`, `capabilities.manageFolders` and
  `capabilities.deleteConversation` announce the extended conversation actions, folder management
  and lease-gated deletion respectively.
- **Items:** (v3.3) `plan` items carry their steps (label at most 300 characters after the
  redactor, state), for the progress row. (v3.2) text items also carry `phase` (`progress` or `final`) and `messageId` (at most
  200 characters) so the phone folds the process like the Mac; `usage` items and the user item's
  `tokenUsage` carry token counts only (`input, output, cacheRead, cacheWrite, total` as
  non-negative integers, `partial`, `includesSubagents`); tool input strings at most 2,000 characters and nesting at most 4; tool results at most
  2,000 characters (full item by handle); thinking only on request. Patches without `kind` are
  classified with the Mac's own item kinds before projection. Notices: `error`-tone notices are
  replaced by "Error on the Mac (details there)" (engine stderr never leaves); other notices and
  limit messages pass the redactor.
  `engineModel` carries the recorded model identifier (at most 100 identifier characters). A tool
  may carry a redacted `fileName` (basename only, at most 160 characters) for Process.
- **Redactor:** every known account email, its local part and any label equal to it become the
  account letter; email patterns, `/Users/<name>` paths and token-like strings are masked.
- **Pending request (event):** `approvalId, provider, toolName, description, inputPreview, sensitive,
  questions (AskUserQuestion)`. Never the engine request id, `suggestions` or `blockedPath`.
- **Limit:** `accountId, message (redacted), resetsAt`; never `lastPrompt`.
- **Events** (allowlist; any other type, including future ones, is dropped): for every conversation,
  `status`, `permission` (projected), `permission-cleared` (with the `approvalId`), `limit`
  (projected), `turn-done`; for the conversation the device is present on, `items` (projected) and
  `draft` (at most 10 per second, coalesced); `catalog` as diffs of projected summaries; `accounts`
  and `prefs` projected; `session-removed`. Never `browser` or `open-session`.
- Phone subscribers sit behind bounded queues wrapped in try/catch; they never block or break `emit`.

## 10. iPhone at rest and in use

- **App lock:** (v3.4) Face ID or passcode at launch and after 15 minutes away (monotonic clock,
  counting sleep), whether or not the iPhone locked meanwhile; Face ID is never shown unless Apex is
  active and the iPhone unlocked. A relaunch by iOS within those 15 minutes, on the same boot, carries
  on from a Keychain item (`session`: the monotonic time Apex was left, the boot time, pairing device
  id and Mac pin (v3.5), the lease id and
  times; this device, readable only while unlocked; deleted when used, on locking and on unpairing).
  Accepted by the user: within 15 minutes of leaving Apex, a person who unlocks the iPhone (its Face ID
  or its passcode) gets Apex unlocked too. Sensitive actions keep their own Face ID. Any error, cancellation
  or unavailability leaves the app locked (no fail-open gate). A
  passcode unlock gives read access only; Face ID unlocks and opens the lease in one step.
- **Privacy cover:** opaque, installed synchronously when the scene stops being active, above sheets;
  Face ID's own transitions cannot remove it. (v3.2) On activation the store first decides whether
  the app locks (monotonic clock, so changing the date cannot keep it unlocked); when locked, every
  presented sheet is closed without animation and the root switches to the lock screen without
  animation before the cover is removed, so only the lock screen is ever revealed.
- **Keychain:** every query names its access group. `K_use`, `K_sens`, pairing data: the app's
  private group. Only the push key and non-command metadata: a group shared with ApexNotif, push key
  as `AfterFirstUnlockThisDeviceOnly`.
- **Data Protection:** app default `NSFileProtectionComplete` (data-protection entitlement); caches,
  drafts, pending operations and attachments explicitly Complete and excluded from backup. (v3.2)
  The frozen body of a pending message is written once to its own file (not re-encoded at each cache
  save) and deleted when the Mac accepted it or the user removed it; unreferenced bodies are pruned. ApexNotif decrypts in memory, writes no
  plaintext, and uses `CompleteUntilFirstUserAuthentication` for any operational file.
- **Composer durability (v3.8):** at most 32 nonempty pairing-bound draft records and 128 MiB of
  content, protected and excluded from backup. Unsent text/photos, new-conversation choices and
  retained audio restore to their original owners. Draft revisions consumed by a durable outgoing
  journal prevent stale autosaves from resurrecting sent content. Later typing remains separate.
  Saves use a generation invalidated by wipe/unpair; delayed work cannot recreate a wiped archive.
  A limit/write failure is reported, never handled by silently dropping a draft. The debounce does
  not promise preservation of the final fraction of a second before an abrupt process crash.
- **Key recovery (v3.8):** temporary protected-data unavailability retries on activation. Persistent
  foreground reconstruction failure exposes Retry and a confirmed re-pair path while remaining
  locked. No automatic key wipe or authentication fallback is introduced for an unavailable key.
- `ThisDeviceOnly` means the item never migrates to another device; backups are handled by the
  exclusion flags above.
- No URL scheme, no universal link, no share extension in v1, no third-party dependency. Interactive
  rich views (`apex-view`) render in a sandboxed `WKWebView` with no origin, network, storage or
  navigation (external links require explicit confirmation and open in Safari). Copy to clipboard is
  local only; (v3.2) system text selection is not offered on conversation content (it would bypass
  the local-only pasteboard), except on test-wallet funding addresses so they can be verified. Links
  in model output and rich views open only as `https`. System logs mark dynamic values private.
- Mode labels are per provider (Codex `auto` is not a classifier).

## 11. Push notifications

- APNs over HTTP/2 from the Mac with normal certificate verification, development environment
  (`api.sandbox.push.apple.com`), topic = the app's bundle id. Provider JWT ES256 (`kid`, `iss`,
  `iat`), `dsaEncoding: 'ieee-p1363'`, refreshed every 20 to 60 minutes. The `.p8` lives in the Mac
  Keychain; if unreadable after an update, push is disabled, never exported or broadened.
- Visible payload: generic alert ("Apex", "Nouvelle activité"), `mutable-content: 1`, no badge, no
  `apns-collapse-id`, whole payload under 4 KiB.
- Envelope v1: custom keys `v: 1`, `k: <keyId>`, `e: base64url(nonce(12) || ciphertext || tag(16))`;
  AES-256-GCM with a fresh random 96-bit nonce; associated data = the UTF-8 bytes of
  `"APEX-PUSH-1\n" + deviceId + "\n" + keyId` (both base64url as registered); plaintext UTF-8 JSON
  `{mid, cid, title, excerpt, exp}` (`mid` 128 bits base64url, `exp` unix seconds). The extension verifies before parsing, refuses expired or
  already seen `mid`, sets `threadIdentifier` after decryption; any failure keeps the generic text.
- One push key per pairing, 32 bytes from `SecRandomCopyBytes` with a random 128-bit `keyId`,
  generated on the iPhone; on the Mac stored apart from the public-key registry (0600) with its
  encryption count; rotated (new `keyId`) after 2^24 messages; deleted on revocation.
- (v3.2) The extension's replay check is serialized (in-process lock and an exclusive file lock); a
  storage failure keeps the generic text.
- **Previews are opt-in.** Default: generic text only. Rich previews can be turned on in the app,
  which explains that Notification Center is outside the app lock and recommends iOS "Show Previews:
  When Unlocked" for Apex.
- A push is a hint: it never authorizes anything.

## 12. Control on the Mac

- Main switch, off by default. Off = no socket, utility process stopped, leases ended.
- Devices: name, paired at, last seen, Tailscale node; revoke one or all (streams closed at once,
  push registration deleted). (v3.2) The list and revocation also work while access is off or
  stopped on an error (a lost iPhone), directly on the registry and the push file. "Reset access"
  deletes every push registration. A folder or file that fails the safety checks is reported, never
  shown as plain "off". Turning access on adds Apex to the login items only if it was not there,
  and turning it off removes only that addition. The registry (`remote/devices.json`, 0600, atomic writes) records the
  pin each device was paired under; entries under another pin are ignored.
- Audit log (`remote/audit.jsonl`, 0600, rotated at 1 MB): time, device, method, result, address,
  never content.
- macOS notifications: new pairing; signature failures (at most once per hour).
- Integration requirements for a hidden launch at login: the accounts, Codex and catalog warm-up and
  the periodic scans run without any window, otherwise the membership check would miss conversations.
- Future connector tools that move money or send messages must be added to `GUARDED_RULES`.

## 13. Residual risks (accepted)

- A compromised Mac or a compromised iOS (jailbreak).
- During an open command lease, a person holding the unlocked phone with Apex in the foreground can
  run commands on the Mac. (v3.4) Also within 15 minutes of leaving the app, if Apex stayed suspended
  while the iPhone locked and was unlocked again (a suspended app is not told about the lock; the
  iPhone's own unlock is then the gate). A cold launch always asks Face ID.
- Sensitive-request Face ID protects explicit approvals; it does not constrain equivalent actions an
  agent can take by other means (shell, integrated browser with saved sessions).
- Prompt injection can steer an agent; native rendering only prevents code execution in the app.
- An agent can read the Mac's process arguments (browser bridge token, wallet address in the
  instructions) and show them in a tool result; they are local-only or public.
- the user approving a pairing without comparing the code; a photographed QR can block a pairing.
- Conversation content cached on the iPhone (encrypted while locked, app lock while unlocked); rich
  previews if the user enables them.
- Any process running as the user on the Mac can read the TLS key file, like every other secret there.
- Tailscale down = no remote access (fail closed).

## 14. Required tests

Each exists as an automated test before the feature ships (Mac: vitest; iPhone: XCTest), plus the
physical-device list.

Transport and network:
1. Connection from a non-allowed node, a tagged node, the Mac itself, a routed address, an unpaired
   node outside a pairing session: closed before TLS. Tailscale unhealthy: a "not running" or
   changed-identity answer closes existing connections at once; two consecutive failed or timed-out
   CLI calls do the same.
2. Wrong or duplicate `Host`; `Origin` or `Sec-Fetch-*` present: refused.
3. TLS 1.2 client: refused. App pinned to another key: refused by the app.
4. Slow headers, slow body, oversized headers or body, compressed body, a third concurrent large
   body, a replayed header set with a large body: cut or refused before buffering.
5. Frontend crash: conversations keep running; the frontend restarts.

Requests:
6. Unknown or revoked device, device under another pin, node mismatch, missing, malformed or
   duplicate headers: 401.
7. Signature over a different method, target, query, body, epoch, pin or device: 401.
8. Replay (same nonce), concurrent identical requests, nonce cache full, server restart, wall-clock
   jump of more than 5 s: no execution under the old epoch.
9. Valid signature, timestamp off: clock error, no execution.
10. Same `operationId` twice (sequential and concurrent): one execution, second gets the result or
    `in_progress`; same id with another body: refused; old `issuedEpoch`: refused.
11. Allowlist, unknown fields, conversation id not in summaries (including `../` and hidden native
    segments), folder outside the rule, model with leading dash or not offered by the target
    account, oversized text, 5th image, wrong magic bytes, unknown mode: refused before any handler.
12. `respond`: stale or reused `approvalId`, wrong `digest`, engine request object replaced (Codex
    key reused after an app-server restart), `updatedInput` attempt, answers with extra keys,
    `remember` present, sensitive allow without `X-Apex-Sig-Sens` or signed by `K_use`: refused.
13. Lease: lease-gated request (including `update`) without lease, with a stale `leaseId`, after 1
    hour idle, after 12 hours, 16 minutes after the last lease heartbeat, after a release, after
    epoch rotation: refused; a deny without message works without lease; a deny with message does
    not; a delayed release naming a superseded lease leaves the current lease open; a heartbeat
    without `leaseId` does not renew a lease; a repeated operation whose lease has since expired
    returns its stored result without dispatching.
14. Mode raise (including Codex `auto` to Claude `auto`), `start` in bypass mode, `delete`,
    `agentChat` `askAgent`/`reply`, `fundingDecision` allow, any tool outside the lease-only
    allowlist (including `ExitPlanMode`, shell/write tools, `Monitor` and unknown names), any
    Antigravity or `CodexPatch` file approval, provider change without `confirmHandover`: refused
    without the required signature or field.
15. Guard off: remote access cannot be enabled; a conversation whose process lacks guard rules
    refuses remote `send`, `continueOn` and `respond`.
15b. Approvals: first page carries pending approvals and limit; an expired record of a still-pending
    request is reissued with a new id, the old id refused; a Codex file approval with a clipped diff
    or a missing item can only be denied remotely; `X-Apex-Digest` equals the hash of the served
    bytes.
15c. Operation table at 90 %: controlled epoch renewal without engine restart; no lost result for
    operations already admitted.

Pairing:
16. Wrong HMAC (session not consumed), reused or expired `pid`, a second different candidate,
    identical keys, missing proof of possession, Mac refusal, Mac timeout, lost final answer
    recovered by status, status signed by another key: as specified. SAS identical on both sides for
    shared test vectors. Re-pairing from the same node revokes the older registration.

Data and lifecycle:
17. Projections and events: metadata fixtures produce no email, org id, path or token; `browser` and
    `open-session` never reach a device; `testWallet` fields never appear; input objects unchanged.
18. Revocation during a stream: closed within 1 s, next request 401. Access off: port closed. Reset:
    old pin refused by the app, sockets gone, ticket keys rotated.
19. Presence expires 60 s after the last client heartbeat; server heartbeats do not renew it; pushes
    resume.
20. Logs and audit contain no body, signature, nonce, key or pairing secret.
21. Push: tampered nonce, tag, associated data, expired or repeated `mid`: generic text kept; payload
    under 4 KiB.

Acceptance after integration: remote access survives an Apex update and a Mac reboot (key file,
registry, APNs key in the Keychain still readable by the ad-hoc signed app), or fails closed with a
message in the Apex window.

Physical iPhone (not provable on the simulator): Secure Enclave keys with production accessibility,
two successive sensitive actions need two Face IDs, pin-only acceptance (expired or name-mismatched
certificate with the right key accepted, right name with another key refused), ATS behaviour, TLS
resumption after a reset, locked-phone notification decryption, privacy cover in the app switcher,
fail-closed app lock.
