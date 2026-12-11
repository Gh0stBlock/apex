// What the Apex window shows about iPhone access (Settings > iPhone).

/** `expiresAt` values are wall-clock milliseconds (Date.now()). */
type RemotePairing =
  | { phase: 'idle' }
  /** The QR code as rows of 0/1 modules; the pairing secret itself never reaches the window. */
  | { phase: 'open'; matrix: string[]; expiresAt: number }
  | { phase: 'confirm'; name: string; code: string; expiresAt: number }
  | { phase: 'allowed' | 'refused'; name: string }

export interface RemoteDevice {
  id: string
  name: string
  /** Tailscale node the device was paired from. */
  nodeId: string
  pairedAt: number
  lastSeenAt: number | null
}

export type TailscaleSetupStatus =
  | 'ready'
  | 'not-installed'
  | 'stopped'
  | 'needs-login'
  | 'no-magic-dns'
  | 'mismatch'
  | 'unknown'

export type TailscaleAction = 'install-mac' | 'open-mac' | 'open-dns' | 'install-iphone' | 'recheck'

export interface RemoteView {
  enabled: boolean
  status: 'off' | 'starting' | 'on' | 'waiting-tailscale' | 'error'
  error?: string
  host?: string
  /** Guided Tailscale diagnosis shown in Settings > iPhone when waiting for Tailscale. */
  tailscaleSetup?: TailscaleSetupStatus
  pairing: RemotePairing
  devices: RemoteDevice[]
  pushConfigured: boolean
  dictation: boolean
  /** The launchd watchdog that restarts a frozen Apex: loaded, or refused (e.g. switched off in Login Items).
   *  Absent outside the packaged Mac app. */
  watchdog?: 'ok' | 'missing'
}

export interface RemoteApi {
  state(): Promise<RemoteView>
  setEnabled(on: boolean): Promise<RemoteView>
  startPairing(): Promise<RemoteView>
  endPairing(): Promise<RemoteView>
  decidePairing(allow: boolean): Promise<RemoteView>
  revoke(id: string): Promise<RemoteView>
  revokeAll(): Promise<RemoteView>
  reset(): Promise<RemoteView>
  chooseApnsKey(): Promise<RemoteView>
  tailscaleAction(action: TailscaleAction): Promise<RemoteView>
  onChange(cb: (view: RemoteView) => void): () => void
}
