/** Resolve addresses without letting remote pages or tool input launch OS URL handlers. */
export function browserUrl(input: string): string {
  const value = input.trim()
  if (value === 'about:blank') return value
  let address = value
  if (!/^[a-z][a-z\d+.-]*:/i.test(address) || /^localhost(:|\/|$)/i.test(address) || /^127\.0\.0\.1(:|\/|$)/.test(address)) {
    address = /\s/.test(address) || !/[.:/]/.test(address)
      ? `https://www.google.com/search?q=${encodeURIComponent(address)}`
      : /^(localhost|127\.0\.0\.1)(:|\/|$)/i.test(address) ? `http://${address}` : `https://${address}`
  }
  const url = new URL(address)
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Le navigateur accepte uniquement les adresses HTTP ou HTTPS.')
  if (url.username || url.password) throw new Error('Utilise la page de connexion du site plutôt que des identifiants dans l’adresse.')
  if (linkLocalHost(url.hostname)) throw new Error('Adresse réseau locale réservée (métadonnées cloud) refusée.')
  return url.href
}

/**
 * Link-local and cloud metadata hosts (169.254.0.0/16, fe80::/10, their IPv4-mapped forms, metadata names).
 * Takes a WHATWG-normalized hostname, so decimal, octal and hex IPv4 spellings already read as dotted quads.
 */
export function linkLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true
  const embedded = /^::(?:ffff:(?:0:)?)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
  if (embedded && (parseInt(embedded[1], 16) >> 8) === 169 && (parseInt(embedded[1], 16) & 0xff) === 254) return true
  const dotted = /^::(?:ffff:(?:0:)?)?(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host)
  if (dotted && dotted[1] === '169' && dotted[2] === '254') return true
  return host === 'metadata.google.internal' || host === 'metadata.goog' || host === 'instance-data' || host === 'instance-data.ec2.internal'
}

/**
 * A request URL safe to show an agent: OAuth codes, access tokens, signed-URL signatures and API keys usually
 * travel in query strings or fragments, so every value there is replaced; scheme, host and path stay.
 */
export function redactedRequestUrl(value: string): string {
  let url: URL
  try { url = new URL(value) } catch { return String(value ?? '').split(/[?#]/)[0].slice(0, 600) }
  if (url.protocol === 'data:') return 'data:<redacted>'
  url.username = ''; url.password = ''
  const keys = [...url.searchParams.keys()]
  const query = keys.length ? '?' + keys.map(key => `${encodeURIComponent(key).slice(0, 80)}=<redacted>`).join('&') : url.search ? '?<redacted>' : ''
  return `${url.origin !== 'null' ? url.origin : url.protocol}${url.pathname}${query}${url.hash ? '#<redacted>' : ''}`.slice(0, 600)
}

/** The site of a web address, wide on purpose (last two labels): documents that can reach each other always share it. */
export function browserSite(input: string): string {
  let host: string
  try { const url = new URL(String(input ?? '')); host = (url.hostname || new URL(url.origin).hostname).toLowerCase().replace(/\.$/, '') } catch { return '' }
  return /^[\d.]+$|:/.test(host) ? host : host.split('.').slice(-2).join('.')
}

/** Navigations inside a page (redirects, iframes): in-page documents stay allowed, every web address is judged. */
export function browserFrameAllowed(input: string, isMainFrame: boolean): boolean {
  const value = String(input ?? '')
  if (!isMainFrame && /^(?:about:(?:blank|srcdoc)(?:[?#]|$)|data:|blob:https?:\/\/)/i.test(value)) return true
  try { browserUrl(value); return /^(?:https?:|about:blank$)/i.test(value) } catch { return false }
}

export interface BrowserViewportBounds {x:number;y:number;width:number;height:number}
/** A window-local renderer mount. Released or superseded measurements cannot revive a native view. */
export interface BrowserViewportLease {revision:number;release?:boolean}
/** DOM rectangles use CSS pixels; native Electron views use DIPs. Retina scale is not an extra factor. */
export function nativeBrowserBounds(css:BrowserViewportBounds,zoom:number,content:{width:number;height:number}):BrowserViewportBounds|null {
  if(![css.x,css.y,css.width,css.height,zoom,content.width,content.height].every(Number.isFinite) || css.width<=0 || css.height<=0 || zoom<=0 || content.width<=0 || content.height<=0)return null
  const x=Math.max(0,Math.round(css.x*zoom)),y=Math.max(0,Math.round(css.y*zoom))
  const right=Math.min(Math.floor(content.width),Math.round((css.x+css.width)*zoom)),bottom=Math.min(Math.floor(content.height),Math.round((css.y+css.height)*zoom))
  return right>x && bottom>y?{x,y,width:right-x,height:bottom-y}:null
}

/** Who is calling a browser tool: its permission mode and whether it runs an unattended Agent Chat auto-reply turn. */
export interface BrowserCaller {permissionMode?:string;unattended?:boolean}
/** Tools that run scripts, send files, act on signed-in sites for the caller or list the vault. */
export const RESTRICTED_BROWSER_TOOLS=new Set(['browser_evaluate','browser_upload','browser_fill','browser_type','browser_click','browser_key','browser_drag','browser_dialog','browser_vault_list','browser_vault_fill','browser_vault_request','browser_vault_save'])
/** Why a caller may not use this tool now, or undefined. Plan mode is read-only; peer-triggered turns are untrusted. */
export function restrictedBrowserTool(name:string,caller:BrowserCaller):string|undefined {
  if(!RESTRICTED_BROWSER_TOOLS.has(name))return undefined
  if(caller.permissionMode==='plan')return `${name} est indisponible en mode Plan (lecture seule). Demande à la personne de changer de mode.`
  if(caller.unattended)return `${name} est indisponible pendant une réponse automatique Agent Chat déclenchée par un message externe.`
  return undefined
}
