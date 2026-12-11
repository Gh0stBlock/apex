import {execFile,spawn} from 'node:child_process'
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,utimesSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {rescueScript,WATCHDOG_SCRIPT} from '../src/main/watchdog'

// The real zsh agent and rescue against fake ps/pgrep/sample/open/caffeinate/launchctl/sleep. The fake pgrep applies
// the scripts' own regular expressions to a fake process table, so the patterns themselves are tested.
// Every `sleep N` in both scripts paces a bounded poll (a process to exit, a request to be consumed): the fake sleep
// waits N*SLEEP_SCALE seconds, so each poll keeps its iteration count. Windows the scripts measure with $EPOCHSECONDS
// (the rescue budget, the 30 s reopen spacing) are real seconds: the rescue gets a small `budget` instead.
export const SLEEP_SCALE=0.05
export const APP='/Applications/Apex.app'
export const APEX=`${APP}/Contents/MacOS/Apex`
const HELPER=`${APP}/Contents/Frameworks/Apex Helper.app/Contents/MacOS/Apex Helper --type=utility`
const dirs:string[]=[]
const spawned:number[]=[]
export const temp=()=>{const dir=mkdtempSync(join(tmpdir(),'apex-watchdog-'));dirs.push(dir);return dir}
/** For afterEach: kills every fake Apex and removes every temporary folder. */
export function cleanWatchdogFixtures():void {
  for(const pid of spawned.splice(0))try {process.kill(pid,'SIGKILL')} catch { /* gone */ }
  for(const dir of dirs.splice(0)){try {chmodSync(join(dir,'full'),0o700)} catch { /* none */ } rmSync(dir,{recursive:true,force:true})}
}
let sharedBin:string|undefined
/** The fake tools, written once per test process: macOS checks every newly written executable on its first run
 *  (about 0.25 s each here), so each world passes its own files through FAKE_* variables instead. */
function fakeBin():string {
  if(sharedBin)return sharedBin
  const dir=mkdtempSync(join(tmpdir(),'apex-watchdog-bin-'))
  const tool=(name:string,body:string)=>{writeFileSync(join(dir,name),`#!/bin/sh\n${body}\n`);chmodSync(join(dir,name),0o755)}
  tool('ps',`awk -F'\\t' -v p="$2" '$1==p {print $2}' "$FAKE_TABLE"`)
  tool('pgrep',`pat=""; quiet=0
while [ $# -gt 0 ]; do case "$1" in -u) shift 2;; -f) shift;; -q) quiet=1; shift;; *) pat="$1"; shift;; esac; done
found=1
while IFS="$(printf '\\t')" read -r p cmd; do
  if printf '%s\\n' "$cmd" | grep -Eq -- "$pat" && kill -0 "$p" 2>/dev/null; then found=0; [ $quiet = 1 ] || echo "$p"; fi
done < "$FAKE_TABLE"
exit $found`)
  tool('sample',`echo "sample $*" >> "$FAKE_CALLS"`)
  tool('caffeinate',`echo "caffeinate $1 $2" >> "$FAKE_CALLS"`)
  tool('sleep',`exec /bin/sleep "$(/usr/bin/awk -v s="$1" 'BEGIN{print s*${SLEEP_SCALE}}')"`)
  // "asuser" runs the command it is given (the rescue opens Apex in the GUI session with it).
  tool('launchctl',`echo "launchctl $*" >> "$FAKE_CALLS"
case "$1" in asuser) shift 2; exec "$@";; esac
[ "$FAKE_WATCHDOG" = absent ] && case "$1" in print|kickstart) exit 113;; bootstrap) exit 5;; esac
exit 0`)
  // "Opening" Apex starts a new live process that beats and reports its iPhone access, like the real app.
  tool('open',`echo "open $*" >> "$FAKE_CALLS"
case "$*" in *Apex*) [ "$(cat "$FAKE_MODE")" = fail ] && exit 1
  /bin/sleep 60 >/dev/null 2>&1 & echo $! >> "$FAKE_BORN"; printf '%s\\t%s\\n' $! "${APEX}" >> "$FAKE_TABLE"
  echo "{\\"pid\\":$!,\\"at\\":$(date +%s),\\"state\\":\\"running\\"}" > "$FAKE_REMOTE/heartbeat.json"
  [ "$FAKE_ACCESS" = 1 ] && echo "{\\"pid\\":$!,\\"status\\":\\"on\\"}" > "$FAKE_REMOTE/status.json";; esac
exit 0`)
  return sharedBin=dir
}
/** For afterAll: removes the fake tools. */
export function removeFakeBin():void {if(sharedBin)rmSync(sharedBin,{recursive:true,force:true});sharedBin=undefined}
export interface Options {statusPid?:number;status?:string;statusAge?:number;enabled?:boolean;state?:string;pid?:number;age?:number;awakeFor?:number;command?:string;tailscale?:boolean;tick?:number;request?:boolean;beat?:boolean;apexPids?:number[];helpers?:number[];strangerFor?:number;diskFull?:boolean;watchdog?:'present'|'stuck'|'absent';installer?:boolean;marker?:number;restartedAgo?:number;clockBack?:number;opensAccess?:boolean;budget?:number;consume?:number}
export function world(o:Options) {
  const root=temp(),remote=join(root,'remote'),calls=join(root,'calls.log'),born=join(root,'born.log'),table=join(root,'procs.tsv'),mode=join(root,'open-mode')
  mkdirSync(remote)
  const now=Math.floor(Date.now()/1000),pid=o.pid ?? 999999
  writeFileSync(join(remote,'status.json'),JSON.stringify({at:'x',pid:o.statusPid ?? pid,status:o.status ?? 'on',error:null}))
  if(o.statusAge)utimesSync(join(remote,'status.json'),now-o.statusAge,now-o.statusAge)
  // iPhone access as set by the user: the watchdog follows config.json, the status is only reported.
  writeFileSync(join(remote,'config.json'),JSON.stringify({enabled:o.enabled ?? o.status!=='off',loginItem:true}))
  if(o.beat!==false)writeFileSync(join(remote,'heartbeat.json'),JSON.stringify({pid,at:now-(o.age ?? 600),state:o.state ?? 'running'}))
  if(o.request)writeFileSync(join(remote,'restart-request'),'')
  if(o.marker!==undefined)writeFileSync(join(remote,'watchdog-restarting'),`${now-o.marker} ${pid}`)
  const rows=[...(o.apexPids ?? [pid]).filter(p=>!(o.command && p===pid)).map(p=>`${p}\t${APEX}`),...(o.command?[`${pid}\t${o.command}`]:[]),...(o.helpers ?? []).map(p=>`${p}\t${HELPER}`),
    `${process.pid}\tless /tmp/apply-update.sh`]
  if(o.tailscale!==false)rows.push(`${process.pid}\t/Library/SystemExtensions/x/Contents/MacOS/IPNExtension`)
  if(o.installer)rows.push(`${process.pid}\t/bin/zsh ${APP}/Contents/Resources/apply-update.sh 123 /x/releases/1/Apex.app /x 1`)
  writeFileSync(table,rows.join('\n')+'\n')
  writeFileSync(mode,'apex')
  const bin=fakeBin()
  const script=join(root,'apex-watchdog.zsh');writeFileSync(script,WATCHDOG_SCRIPT)
  const rescue=join(root,'apex-rescue.zsh')
  writeFileSync(join(root,'agent.plist'),'<plist/>')
  writeFileSync(rescue,rescueScript({remoteDir:remote,app:APP,plist:join(root,'agent.plist'),path:`${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,budget:o.budget ?? 6,consume:o.consume ?? 3}))
  let probe=join(remote,'.write-probe')
  if(o.diskFull){const full=join(root,'full');mkdirSync(full);chmodSync(full,0o500);probe=join(full,'probe')}
  const env:Record<string,string>={PATH:`${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,APEX_REMOTE_DIR:remote,APEX_APP:APP,APEX_WATCHDOG_ONCE:'1',APEX_TICK:String(o.tick ?? 5),APEX_AWAKE_SINCE:String(now-(o.awakeFor ?? 1000)),
    APEX_STRANGER_SINCE:String(o.strangerFor===undefined?0:now-o.strangerFor),APEX_DISK_PROBE:probe,
    FAKE_TABLE:table,FAKE_CALLS:calls,FAKE_BORN:born,FAKE_MODE:mode,FAKE_REMOTE:remote,FAKE_WATCHDOG:o.watchdog ?? 'present',FAKE_ACCESS:o.opensAccess===false?'0':'1'}
  if(o.restartedAgo!==undefined)env.APEX_RESTARTED=String(now-o.restartedAgo)
  if(o.clockBack)env.APEX_LAST=String(now+o.clockBack)
  const exec=(file:string,extra:Record<string,string>={},program='/bin/zsh',args=['-f',file])=>new Promise<string>((resolve,reject)=>execFile(program,args,{timeout:25_000,env:{...env,...extra}},(error,stdout)=>{
    for(const line of (existsSync(born)?readFileSync(born,'utf8'):'').split('\n'))if(line)spawned.push(Number(line))
    return error && !extra.ALLOW_FAIL?reject(error):resolve(stdout)
  }))
  const read=(path:string)=>existsSync(path)?readFileSync(path,'utf8'):''
  const beat=()=>JSON.parse(read(join(remote,'heartbeat.json'))) as {pid:number;at:number;state:string}
  return {run:(extra:Record<string,string>={})=>exec(script,extra),openApex:()=>exec('',{},join(bin,'open'),['-g','-a',APP]),beat,rescue:(command:string)=>exec(rescue,{SSH_ORIGINAL_COMMAND:command,ALLOW_FAIL:'1'}),remote,setOpen:(value:'apex'|'fail')=>writeFileSync(mode,value),
    calls:()=>read(calls),log:()=>read(join(remote,'watchdog.log')),marker:()=>read(join(remote,'watchdog-restart.json')),request:()=>existsSync(join(remote,'restart-request')),
    restarting:()=>existsSync(join(remote,'watchdog-restarting')),answer:()=>read(join(remote,'restart-answer')).trim()}
}
export function stuckApex(ignoreTerm=false) {
  const child=ignoreTerm?spawn('/bin/sh',['-c',"trap '' TERM; exec /bin/sleep 300"],{stdio:'ignore'}):spawn('/bin/sleep',['300'],{stdio:'ignore'})
  spawned.push(child.pid!)
  const exited=new Promise<NodeJS.Signals | null>(resolve=>child.once('exit',(_code,signal)=>resolve(signal)))
  return {pid:child.pid!,exited}
}
export const opened=(calls:string)=>calls.split('\n').filter(line=>line.startsWith('open ')).join('\n')
/** Polls a condition a running rescue makes true; fails the test instead of waiting a fixed time. */
export async function until(condition:()=>boolean,what:string,timeoutMs=10_000):Promise<void> {
  for(const start=Date.now();!condition();await new Promise(resolve=>setTimeout(resolve,20)))if(Date.now()-start>timeoutMs)throw Error(`Timed out waiting for ${what}`)
}
