type LocalServerState='listening'|'stopped'|'unknown'
export interface LocalServer {
  port:number
  pid:number
  command:string
  state:LocalServerState
  conversations:{id:string;title:string;association:'process'|'reference'}[]
  lastSeenAt:number
}
export interface LocalServerSnapshot {servers:LocalServer[];checkedAt:number;unavailable:boolean;truncated:boolean}

/** Canonical loopback origins only. Paths, credentials, query strings and remote URLs never reach the UI. */
export function localServerPorts(text:string):number[] {
  const ports=new Set<number>()
  for(const match of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    try {
      const url=new URL(match[0].replace(/[),.;!?*_]+$/,''))
      if(url.username || url.password || !['localhost','127.0.0.1','[::1]','0.0.0.0','[::]'].includes(url.hostname))continue
      const port=Number(url.port || (url.protocol==='https:'?443:80))
      if(Number.isInteger(port) && port>=1 && port<=65535){ports.delete(port);ports.add(port)}
    }catch { /* A partial URL is not a server reference. */ }
  }
  return [...ports].slice(-8)
}
export function localServerIndicator(servers:readonly LocalServer[]):LocalServerState {
  return servers.some(server=>server.state==='listening')?'listening':servers.some(server=>server.state==='unknown')?'unknown':'stopped'
}
export function localServerPreviewUrl(port:number):string {
  if(!Number.isInteger(port) || port<1 || port>65535)throw Error('Port localhost invalide.')
  return `http://localhost:${port}/`
}
export function listeningLocalServers(snapshot:LocalServerSnapshot|null):LocalServer[] {
  if(!snapshot || snapshot.unavailable)return []
  const seen=new Set<number>()
  return snapshot.servers.filter(server=>{
    if(server.state!=='listening' || !Number.isInteger(server.port) || server.port<1 || server.port>65535 || seen.has(server.port))return false
    seen.add(server.port);return true
  })
}
/** Reuse the same loopback server's tab and keep its current route. Never treat a remote host as localhost. */
export function localServerTabMatches(value:string,port:number):boolean {
  try {const url=new URL(value);return ['http:','https:'].includes(url.protocol) && !url.username && !url.password && ['localhost','127.0.0.1','[::1]'].includes(url.hostname) && Number(url.port || (url.protocol==='https:'?443:80))===port}catch{return false}
}
