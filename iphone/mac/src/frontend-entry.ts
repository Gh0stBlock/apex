// Entry of the Electron utility process that runs the network frontend (SECURITY.md section 3).
// It receives its configuration from Apex's main process and talks to the core over the parent
// port. A crash here never stops conversations: the main process restarts it.

import { Frontend, type FrontendConfig } from './server'
import { linkOverPort, type Port } from './link'

interface ParentPort {
  postMessage(message: unknown): void
  on(event: 'message', listener: (e: { data: unknown }) => void): void
}

const parent = (process as unknown as { parentPort: ParentPort }).parentPort
const port: Port = {
  postMessage: (m) => parent.postMessage(m),
  on: (_event, listener) => parent.on('message', (e) => listener(e.data))
}
const link = linkOverPort(port)
let frontend: Frontend | null = null

parent.on('message', (e) => {
  const m = e.data as { kind?: string; config?: FrontendConfig; nodeId?: string; nonce?: unknown }
  if (m.kind === 'start' && m.config) {
    frontend?.stop()
    frontend = new Frontend(m.config, link)
    frontend.start().then(
      () => parent.postMessage({ kind: 'ready' }),
      (err: Error) => parent.postMessage({ kind: 'failed', error: String(err?.message ?? err).slice(0, 200) })
    )
  } else if (m.kind === 'stop') {
    frontend?.stop()
    frontend = null
  } else if (m.kind === 'ping') {
    // Liveness for the main process (src/main/frontendPulse.ts): a hung frontend, one whose port closed or
    // whose connection pool is full is stopped and restarted. No frontend: not started yet, or stopped on purpose.
    const current = frontend
    if (!current) parent.postMessage({ kind: 'pong', nonce: m.nonce, listening: null, saturated: false })
    else void current.saturated().catch(() => false).then((saturated) => parent.postMessage({ kind: 'pong', nonce: m.nonce, listening: current.listening, saturated }))
  } else if (m.kind === 'closeNode' && m.nodeId) {
    frontend?.closeNode(m.nodeId)
  }
})
