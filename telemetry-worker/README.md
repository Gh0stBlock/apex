# Apex Telemetry Worker

Public, auditable Cloudflare Worker powering Apex's zero-identifier telemetry and update manifest endpoint.

## Privacy Guarantees

- **Zero persistent identifiers**: no install ID, no account hash, no device fingerprint, no cookies.
- **No IP or User-Agent storage**: the Worker never reads `CF-Connecting-IP`, `User-Agent`, or any identifying header. For opted-in Tier 1 summaries, only the edge-derived 2-letter `request.cf.country` is recorded in aggregate.
- **Strict allowlist schema**: unknown keys, free-text fields, and bodies over 2 KB are rejected with HTTP `400` / `413`.
- **Small-N suppression**: `/v1/stats` suppresses every bucket with fewer than 10 installs (`count < 10`).

## Routes

- `GET /v1/update?v=&arch=&os=&ch=[&d=&w=&m=&c=]` - Returns the latest version manifest and records an anonymous Tier 0 count only when `d/w/m/c` flags are supplied.
- `POST /v1/usage` - Accepts an opted-in Tier 1 daily summary JSON (`schema: 1`, <= 2 KB).
- `GET /v1/stats` - Returns public aggregate rollups with cells `< 10` suppressed.

## Local Verification

```bash
node --test telemetry-worker/test.mjs
```
