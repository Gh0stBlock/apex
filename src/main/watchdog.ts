// Last line of defence for iPhone access: whatever freezes Apex's main process (a hidden modal, a dark wake,
// a deadlock nobody has met yet), a small launchd agent outside Apex notices the silence and restarts it.
//
// Apex writes a heartbeat every 10 s. The agent checks it every 5 s and, only while iPhone access is on and
// the Mac has been awake for the whole window, restarts Apex once its main process has been silent for 3 min:
// it samples the stuck process for diagnosis, asks it to quit, kills it if needed, then relaunches Apex in the
// background, and keeps reopening it until the new one beats. A clean quit marks the heartbeat "stopped", so a
// quit is never undone.

import {mkdirSync,readFileSync,unlinkSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {writeFileAtomic} from './atomicFile'

export const WATCHDOG_LABEL='com.apex.desktop.watchdog'
export const HEARTBEAT_FILE='heartbeat.json'
export const RESTART_MARKER='watchdog-restart.json'
export const RESTART_REQUEST='restart-request'
/** The watchdog's answer to a restart request, read by the SSH rescue: accepted, or ignored and why. */
export const RESTART_ANSWER='restart-answer'
/** Present while the watchdog is restarting Apex; a watchdog killed midway finishes the job when it starts again. */
export const RESTARTING_MARKER='watchdog-restarting'
/** Written by the watchdog at every check: Apex reloads a watchdog that is loaded but no longer ticking. */
export const WATCHDOG_TICK='watchdog-tick'

interface HeartbeatIo {write(path:string,text:string):void}
const atomicWrite:HeartbeatIo={write(path,text){writeFileAtomic(path,text)}}

/** Proof of life of the main process: written by its own event loop, so it stops when that loop stops. */
export class MainHeartbeat {
  private timer?:ReturnType<typeof setInterval>
  private stopped=false
  constructor(private file:string,private pid=process.pid,private io:HeartbeatIo=atomicWrite,private now=()=>Date.now()){}
  isRunning():boolean {return !!this.timer && !this.stopped}
  start(intervalMs=10_000):void {
    if(this.timer || this.stopped)return
    this.write('running')
    this.timer=setInterval(()=>this.write('running'),intervalMs)
    this.timer.unref?.()
  }
  /** A clean quit: the watchdog must not relaunch what the user closed. "updating" lets it reopen Apex
   *  if the update installer fails to (it has exits that never relaunch). */
  stop(state:'stopped'|'updating'='stopped'):void {
    if(this.timer)clearInterval(this.timer)
    this.timer=undefined
    this.write(state)
    this.stopped=true
  }
  private write(state:'running'|'stopped'|'updating'):void {
    if(this.stopped)return
    // Synchronous on purpose: a tiny local file, and no queued "running" can land after "stopped".
    try {this.io.write(this.file,JSON.stringify({pid:this.pid,at:Math.floor(this.now()/1000),state}))} catch { /* Diagnostics only. */ }
  }
}

/** The agent itself. zsh only, no dependency on Apex's bundle, so it keeps working while Apex is stuck or updating. */
export const WATCHDOG_SCRIPT=`#!/bin/zsh -f
# Apex watchdog, written by Apex (${WATCHDOG_LABEL}). While iPhone access is enabled and Apex is meant to be running,
# it keeps the Mac awake, brings Tailscale back if its network extension disappears, and restarts Apex when
# its main process stops answering, when it vanished without quitting, when an update did not bring it back,
# when iPhone access stays stuck starting, or on request (${RESTART_REQUEST}, e.g. from the iPhone SSH rescue).
# A restart only ends once the new Apex beats: until then Apex is reopened whenever none is running.
# Every action is logged to $APEX_REMOTE_DIR/watchdog.log.
zmodload zsh/datetime
DIR=\${APEX_REMOTE_DIR:?}
APP=\${APEX_APP:-/Applications/Apex.app}
STALE=\${APEX_STALE:-180}
TICK=\${APEX_TICK:-5}
COOLDOWN=\${APEX_COOLDOWN:-180}
PROBE=\${APEX_DISK_PROBE:-$DIR/.write-probe}
awake_since=\${APEX_AWAKE_SINCE:-$EPOCHSECONDS}
last=\${APEX_LAST:-$EPOCHSECONDS}
restarted=\${APEX_RESTARTED:-0}
stranger_since=\${APEX_STRANGER_SINCE:-0}
caffeine=0
tailscale_missing=0
tailscale_opened=0
disk_noted=0
reopened=0
access_restarted=0
access_restarts=0
foreign_pid=""
foreign_since=0
TICKS=\${APEX_TICKS:-0}
APP_RE=\${APP//./[.]}
MARKER="$DIR/${RESTARTING_MARKER}"

note() { print -r -- "$(strftime '%Y-%m-%d %H:%M:%S' $EPOCHSECONDS) $*" >> "$DIR/watchdog.log" }
field() { [[ $2 =~ "\\"$1\\":\\"?([A-Za-z0-9]+)" ]] && print -r -- $match[1] }
is_apex() { [[ $1 == <-> ]] && kill -0 $1 2>/dev/null && [[ "$(ps -p $1 -o command= 2>/dev/null)" == "$APP/Contents/MacOS/Apex"* ]] }
apex_pids() { pgrep -u $UID -f "^\${APP_RE}/Contents/MacOS/Apex"'( |$)' }
bundle_pids() { pgrep -u $UID -f "^\${APP_RE}/Contents/" }
# The update installer as Apex starts it (updates.ts), not any program that mentions its name.
installer() { pgrep -u $UID -f '^/bin/zsh .*/apply-update[.]sh ' >/dev/null }
# A heartbeat that cannot be written (full disk) is not a frozen Apex. A real write, like Apex's own:
# df misses the purgeable space APFS frees on demand.
disk_ok() { { print -r -- $EPOCHSECONDS > "$PROBE" } 2>/dev/null && rm -f "$PROBE" }

# A diagnostic must never hold up the rescue: sample gets ten seconds at most.
sample_bounded() {
  sample $1 3 -file "$2" >/dev/null 2>&1 &
  local s=$! i
  for i in {1..10}; do kill -0 $s 2>/dev/null || return 0; sleep 1; done
  kill -KILL $s 2>/dev/null
}

stop_pid() {
  local i
  kill -TERM $1 2>/dev/null
  for i in {1..10}; do kill -0 $1 2>/dev/null || return 0; sleep 1; done
  note "Apex $1 ignored TERM: killing"; kill -KILL $1 2>/dev/null; sleep 1
}

kill_helpers() { local p; for p in \${(f)"$(bundle_pids)"}; do [[ $p == <-> ]] && kill -KILL $p 2>/dev/null; done }

rotate() {
  local -a stalls=("$DIR"/stall-*.txt(N.om))
  (( \${#stalls} > 5 )) && rm -f -- \${stalls[6,-1]}
  local size=$(stat -f %z "$DIR/watchdog.log" 2>/dev/null)
  if [[ $size == <-> ]] && (( size > 524288 )); then
    tail -n 2000 "$DIR/watchdog.log" > "$DIR/watchdog.log.tmp" && mv -f "$DIR/watchdog.log.tmp" "$DIR/watchdog.log"
  fi
}

beat_pid() { local b=""; [[ -r "$DIR/${HEARTBEAT_FILE}" ]] && b="$(<"$DIR/${HEARTBEAT_FILE}")"; field pid "$b" }

# Stops every Apex of this bundle (sampling the frozen one first), clears leftover helpers that could keep
# the iPhone port, then relaunches Apex in the background. The marker ("<time> <pid of the last heartbeat>")
# stays until an Apex other than the stopped one beats, quits or updates after it.
restart_apex() {
  local pid=$1 age=$2 code=$3 reason=$4 p i
  note "restarting Apex: $reason"
  print -r -- "$EPOCHSECONDS $(beat_pid)" > "$MARKER"
  if is_apex $pid; then
    (( age >= 30 )) || [[ $code == access ]] && sample_bounded $pid "$DIR/stall-$(strftime '%Y%m%d-%H%M%S' $EPOCHSECONDS).txt"
    stop_pid $pid
  fi
  for p in \${(f)"$(apex_pids)"}; do [[ $p == <-> ]] && stop_pid $p; done
  for i in {1..5}; do [[ -z "$(bundle_pids)" ]] && break; sleep 1; done
  kill_helpers
  restarted=$EPOCHSECONDS; reopened=$restarted
  # The old Apex is gone and has written its last heartbeat ("stopped" on TERM): anything newer is the new one.
  print -r -- "$restarted $(beat_pid)" > "$MARKER"
  print -r -- "{\\"at\\":$restarted,\\"silentFor\\":$age,\\"pid\\":\${pid:-0},\\"reason\\":\\"$code\\"}" > "$DIR/${RESTART_MARKER}"
  open -g -a "$APP" || note "relaunch failed: trying again shortly"
  rotate
}

# A restart is over once an Apex beats after it started. Until then (open failed, the new Apex died before
# its first beat, this watchdog was killed midway), reopen Apex whenever none is running.
finish_restart() {
  [[ -e "$MARKER" ]] || return 0
  local -a mark=(\${=$(<"$MARKER")})
  local since=\${mark[1]:-0} old=\${mark[2]:-}
  [[ $since == <-> ]] || since=0
  # A new Apex beat (still alive), or quit / updated on its own since: the restart is over.
  if (( at >= since )) && [[ $pid == <-> && $pid != $old ]] && { [[ $state != running ]] || is_apex $pid }; then rm -f "$MARKER"; return 0; fi
  # Left by a power loss or a reboot: Apex opens at login by itself; never reopen what may have been closed since.
  if (( now - since > 900 || now < since )); then note "dropping an unfinished restart"; rm -f "$MARKER"; return 0; fi
  [[ -n "$(apex_pids)" ]] && return 0
  installer && return 0
  (( now - reopened >= 30 )) || return 0
  reopened=$now
  note "Apex is not back after a restart: opening it again"
  kill_helpers
  open -g -a "$APP" || note "relaunch failed: trying again shortly"
}

# iPhone access stuck while Apex beats: "starting" for 10 min (it takes seconds), or this Apex never reported
# it at all (its status.json carries its pid). Something inside hangs. Twice at most, then left to a person.
access_stuck() {
  [[ $state == running ]] && (( now - access_restarted >= 1800 && access_restarts < 2 )) || return 1
  local s=""; [[ -r "$DIR/status.json" ]] && s="$(<"$DIR/status.json")"
  if [[ $(field pid "$s") != $pid ]]; then
    [[ $foreign_pid == $pid ]] || { foreign_pid=$pid; foreign_since=$now }
    (( now - foreign_since >= 600 )) && disk_ok
    return
  fi
  foreign_pid=""
  if [[ $(field status "$s") != starting ]]; then [[ $(field status "$s") == on ]] && access_restarts=0; return 1; fi
  local m=$(stat -f %m "$DIR/status.json" 2>/dev/null)
  [[ $m == <-> ]] && (( now - m >= 600 ))
}

check() {
  local now=$EPOCHSECONDS
  # A long gap (the Mac slept) or a clock jump: give Apex a full window to catch up. A clock that went
  # back would also push every "last time" into the future and block restarts: move them back with it.
  if (( now < last )); then
    local back=$(( now - last ))
    (( restarted )) && (( restarted += back )); (( tailscale_opened )) && (( tailscale_opened += back ))
    (( stranger_since )) && (( stranger_since += back )); (( disk_noted )) && (( disk_noted += back ))
    (( reopened )) && (( reopened += back )); (( access_restarted )) && (( access_restarted += back ))
    (( foreign_since )) && (( foreign_since += back ))
    awake_since=$now
  elif (( now - last > 60 )); then awake_since=$now
  fi
  last=$now
  # Proof of life for Apex, which reloads a loaded but silent watchdog.
  { print -r -- $now > "$DIR/${WATCHDOG_TICK}" } 2>/dev/null
  local beat="" state="" pid="" at="" on=0
  [[ -r "$DIR/${HEARTBEAT_FILE}" ]] && beat="$(<"$DIR/${HEARTBEAT_FILE}")"
  state=$(field state "$beat"); pid=$(field pid "$beat"); at=$(field at "$beat")
  [[ $at == <-> ]] || at=$now
  local age=$(( now - at ))
  # iPhone access as the user set it, not its momentary status: "waiting-tailscale" or "error" is when help is needed.
  [[ -r "$DIR/config.json" && "$(<"$DIR/config.json")" =~ '"enabled"[[:space:]]*:[[:space:]]*true' ]] && on=1

  # A person asked for it (SSH rescue, an agent): restart now, whatever the heartbeat says. The answer is
  # written before the request disappears, so the rescue always knows what happened.
  if [[ -e "$DIR/${RESTART_REQUEST}" ]]; then
    local answer=accepted
    if [[ $state == updating ]] && { (( age < 300 )) || { (( age < 900 )) && installer } }; then answer=updating
    elif (( now - restarted < 60 )); then answer=recent; fi
    print -r -- $answer > "$DIR/${RESTART_ANSWER}"
    rm -f "$DIR/${RESTART_REQUEST}"
    case $answer in
      updating) note "restart request ignored: an update is being installed" ;;
      recent) note "restart request ignored: Apex was restarted less than a minute ago" ;;
      *) restart_apex "$pid" $age requested "requested" ;;
    esac
    return 0
  fi

  finish_restart

  # Quit normally (Cmd+Q) and nothing running: let the Mac sleep and leave everything alone.
  local closed=0
  [[ $state == stopped && ! -e "$MARKER" ]] && ! is_apex $pid && [[ -z "$(apex_pids)" ]] && closed=1

  # Keep the Mac awake on its own while iPhone access is enabled, even if Apex is dead or frozen.
  if (( on && ! closed )); then
    (( caffeine )) && kill -0 $caffeine 2>/dev/null || { caffeinate -i -w $$ & caffeine=$! }
  elif (( caffeine )); then kill $caffeine 2>/dev/null; caffeine=0
  fi
  (( on && ! closed )) || return 0

  # Tailscale carries the iPhone link: bring it back if its network extension is gone.
  if pgrep -q IPNExtension; then tailscale_missing=0
  elif (( ++tailscale_missing * TICK >= 30 && now - tailscale_opened >= 300 )); then
    tailscale_opened=$now; note "Tailscale network extension missing: opening Tailscale"; open -g -a Tailscale
  fi

  # Closed for an update: the installer relaunches Apex within seconds, and gives up after 2 min if the old
  # Apex never exits. Not back after 5 min awake (15 min if the installer still runs): reopen Apex.
  if [[ $state == updating ]]; then
    (( age >= 300 && now - awake_since >= 60 && now - restarted >= COOLDOWN )) || return 0
    (( age < 900 )) && installer && return 0
    restart_apex "$pid" $age update "Apex did not come back after an update"
    return 0
  fi

  (( now - awake_since >= STALE && now - restarted >= COOLDOWN )) || return 0
  if is_apex $pid; then
    stranger_since=0
    if (( age < STALE )); then
      if access_stuck; then
        access_restarted=$now; (( access_restarts++ ))
        restart_apex $pid 0 access "iPhone access not up after 10 min"
      fi
      return 0
    fi
    # A full disk stops the heartbeat file, not Apex: restarting would not help.
    if ! disk_ok; then (( now - disk_noted >= 3600 )) && { disk_noted=$now; note "heartbeat stale but the disk is full: not restarting" }; return 0; fi
    if [[ $state == stopped ]]; then
      # Quit by the user but stuck closing (iPhone access already off): end it, do not reopen what was closed.
      note "Apex $pid has been closing for \${age}s: stopping it"
      stop_pid $pid
      [[ -z "$(apex_pids)" ]] && kill_helpers
      return 0
    fi
    [[ $state == running ]] || return 0
    restart_apex $pid $age stalled "main process $pid silent for \${age}s"
    return 0
  fi
  # Nothing alive at the heartbeat's pid (gone, reused by another program, or no heartbeat yet).
  if [[ -n "$(apex_pids)" ]]; then
    # Another Apex is starting (it beats within seconds) or froze before its first beat.
    disk_ok || return 0
    (( stranger_since )) || stranger_since=$now
    local waited=$(( now - stranger_since ))
    (( waited >= STALE )) || return 0
    stranger_since=0
    restart_apex "" $waited stalled "an Apex instance never wrote a heartbeat"
    return 0
  fi
  stranger_since=0
  [[ $state == running && $pid == <-> ]] && (( age >= 30 )) || return 0
  restart_apex $pid $age gone "Apex $pid is gone without quitting"
}

if [[ -n \${APEX_WATCHDOG_ONCE:-} ]]; then check; exit 0; fi
# APEX_TICKS (tests): a fixed number of checks in one process, to test what the watchdog remembers.
n=0
while true; do
  check
  (( TICKS && ++n >= TICKS )) && exit 0
  sleep $TICK
done
`

/** Run over SSH by the iPhone's rescue key (forced command): "status" or "restart", nothing else. Paths are
 *  baked in; `path`, `budget` and `consume` exist for tests. */
export function rescueScript(o:{remoteDir:string;app:string;plist?:string;path?:string;budget?:number;consume?:number}):string {
  const quote=(text:string)=>`'${text.replace(/'/g,`'\\''`)}'`
  return `#!/bin/zsh -f
# Apex rescue, written by Apex. The only command the iPhone's SSH key may run (authorized_keys forced
# command): "status" reports, "restart" asks the watchdog to restart Apex (or does it itself if the
# watchdog is missing or stuck) and waits, at most about a minute, for Apex and its iPhone access.
# Every path below is fixed when Apex writes this file: nothing comes from the SSH environment.
zmodload zsh/datetime
export PATH=${quote(o.path ?? '/usr/bin:/bin:/usr/sbin:/sbin')}
DIR=${quote(o.remoteDir)}
APP=${quote(o.app)}
PLIST=${quote(o.plist ?? '')}
BUDGET=${Math.floor(o.budget ?? 55)}
CONSUME=${Math.floor(o.consume ?? 8)}
JOB=gui/$UID/${WATCHDOG_LABEL}
MARKER="$DIR/${RESTARTING_MARKER}"
APP_RE=\${APP//./[.]}
T0=$EPOCHSECONDS
field() { [[ $2 =~ "\\"$1\\":\\"?([A-Za-z0-9-]+)" ]] && print -r -- $match[1] }
read_beat() { beat=""; [[ -r "$DIR/${HEARTBEAT_FILE}" ]] && beat="$(<"$DIR/${HEARTBEAT_FILE}")"; pid=$(field pid "$beat"); at=$(field at "$beat"); state=$(field state "$beat") }
apex_pids() { pgrep -u $UID -f "^\${APP_RE}/Contents/MacOS/Apex"'( |$)' }
bundle_pids() { pgrep -u $UID -f "^\${APP_RE}/Contents/" }
installer() { pgrep -u $UID -f '^/bin/zsh .*/apply-update[.]sh ' >/dev/null }
alive() { [[ $pid == <-> ]] && kill -0 $pid 2>/dev/null && [[ "$(ps -p $pid -o command= 2>/dev/null)" == "$APP/Contents/MacOS/Apex"* ]] }
loaded() { launchctl print $JOB >/dev/null 2>&1 }
enabled() { [[ -r "$DIR/config.json" && "$(<"$DIR/config.json")" =~ '"enabled"[[:space:]]*:[[:space:]]*true' ]] }
# iPhone access as reported by the running Apex itself: status.json is not cleared when an Apex dies.
access() {
  local s=""; [[ -r "$DIR/status.json" ]] && s="$(<"$DIR/status.json")"
  if [[ $(field pid "$s") == $pid ]]; then print -r -- $(field status "$s"); else print -r -- "pas encore démarré"; fi
}
# A restart the watchdog started less than 90 s ago (an older marker is a watchdog that died midway).
restarting() { local -a mark=(); [[ -r "$MARKER" ]] && mark=(\${=$(<"$MARKER")}); [[ \${mark[1]:-} == <-> ]] && (( EPOCHSECONDS - mark[1] < 90 )) }
left() { print -r -- $(( T0 + BUDGET - EPOCHSECONDS )) }
report() {
  read_beat
  local age=$(( EPOCHSECONDS - \${at:-0} ))
  if [[ $state == running ]] && alive; then
    if (( age < 30 )); then print "Apex répond (signe de vie il y a \${age} s)."
    else print "Apex ne répond plus depuis $(( age / 60 )) min $(( age % 60 )) s."; fi
    if enabled; then print "Accès iPhone : $(access)"; else print "Accès iPhone : désactivé dans Apex"; fi
  else
    if [[ $state == stopped ]]; then print "Apex est fermé (fermeture normale)."
    elif [[ $state == updating ]]; then print "Apex s'est fermé pour une mise à jour il y a $(( age / 60 )) min."
    else print "Apex n'est pas lancé."; fi
    print "Accès iPhone : coupé"
  fi
  if loaded; then print "Gardien : actif"; else print "Gardien : absent"; fi
}
consumed() { local i; for (( i = 0; i <= $1; i++ )); do [[ -e "$DIR/${RESTART_REQUEST}" ]] || return 0; (( i < $1 )) && sleep 1; done; return 1 }
# From an SSH session, open the app in the logged-in user's GUI session when possible.
launch() { local o=\${commands[open]:-/usr/bin/open}; launchctl asuser $UID "$o" -g -a "$APP" 2>/dev/null || "$o" -g -a "$APP" }
direct_restart() {
  local p i
  for p in \${(f)"$(apex_pids)"}; do
    [[ $p == <-> ]] || continue
    kill -TERM $p 2>/dev/null
    for i in {1..8}; do kill -0 $p 2>/dev/null || break; sleep 1; done
    kill -KILL $p 2>/dev/null
  done
  for p in \${(f)"$(bundle_pids)"}; do [[ $p == <-> ]] && kill -KILL $p 2>/dev/null; done
  launch
}
updating_message() { print "Mise à jour d'Apex en cours : relance refusée pour ne pas l'interrompre. Redemande l'état dans 5 min."; report; exit 0 }
answer() {
  local a=""; [[ -r "$DIR/${RESTART_ANSWER}" ]] && a="$(<"$DIR/${RESTART_ANSWER}")"
  case $a in
    updating) updating_message ;;
    recent) print "Apex vient d'être relancé (moins d'une minute)."; report; exit 0 ;;
  esac
}
cmd=\${(L)\${\${SSH_ORIGINAL_COMMAND:-status}//[[:space:]]/}}
case $cmd in
  restart|relancer)
    read_beat; before=$pid
    # Same rule as the watchdog: never cut an update that may still be installing.
    age=$(( EPOCHSECONDS - \${at:-0} ))
    [[ $state == updating ]] && { (( age < 300 )) || { (( age < 900 )) && installer } } && updating_message
    rm -f "$DIR/${RESTART_ANSWER}"
    if ! { : > "$DIR/${RESTART_REQUEST}" } 2>/dev/null; then print "Demande impossible à écrire (disque plein ?) : relance directe."; direct_restart
    else
      loaded || { [[ -r $PLIST ]] && launchctl bootstrap gui/$UID "$PLIST" >/dev/null 2>&1 }
      if loaded && consumed $CONSUME; then answer; print "Relance demandée au gardien..."
      # Busy restarting Apex already (sampling, stopping): wait for that restart; the request is answered "recent".
      elif loaded && restarting; then rm -f "$DIR/${RESTART_REQUEST}"; print "Le gardien relance déjà Apex..."
      elif loaded && launchctl kickstart -k $JOB >/dev/null 2>&1 && consumed $CONSUME; then answer; print "Gardien relancé, relance demandée..."
      else rm -f "$DIR/${RESTART_REQUEST}"; print "Gardien indisponible : relance directe."; direct_restart; fi
    fi
    nudged=0
    while (( $(left) > 0 )); do
      sleep 1; read_beat
      if [[ $state == running && $pid != $before ]] && alive; then
        if ! enabled; then print "Apex relancé (process $pid). Accès iPhone désactivé dans Apex."; report; exit 0; fi
        while (( $(left) > 0 )) && [[ $(access) != on ]]; do sleep 1; done
        if [[ $(access) == on ]]; then print "Apex relancé (process $pid), accès iPhone revenu."
        else print "Apex relancé (process $pid), accès iPhone pas encore prêt."; fi
        report; exit 0
      fi
      # Halfway, no Apex at all and no restart under way (one cut short): open it once more.
      if (( ! nudged && EPOCHSECONDS - T0 >= BUDGET / 2 )) && [[ -z "$(apex_pids)" ]] && ! restarting; then nudged=1; launch; fi
    done
    print "Apex n'est pas encore revenu. Redemande l'état dans une minute."; report; exit 1 ;;
  *) report ;;
esac
`
}

/** The authorized_keys line for the iPhone rescue key: the iPhone's own Tailscale addresses only (100.64.0.0/10
 *  is also carrier NAT space), forced command, no shell, no forwarding. sshd runs the command through the login
 *  shell, so the path is single-quoted and may not contain quotes, backslashes, "$" or backticks. zsh -f keeps the
 *  user's startup files out of the rescue itself (the login shell sshd starts first still reads ~/.zshenv). */
export function rescueAuthorizedKey(publicKey:string,script:string,from:string[]):string {
  const key=publicKey.trim()
  if(!/^(ssh-ed25519|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|ssh-rsa) [A-Za-z0-9+/]+={0,3}( [^\n\r"]*)?$/.test(key))throw Error('Not an SSH public key.')
  if(!script.startsWith('/') || /['"\n\r\\$`]/.test(script))throw Error('Unsupported rescue script path.')
  if(!from.length || from.some(a=>!/^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(a)))throw Error('Unsupported source address.')
  return `from="${from.join(',')}",restrict,command="/bin/zsh -f '${script}'" ${key.split(' ').slice(0,2).join(' ')} apex-rescue`
}

const xml=(text:string)=>text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')

export function watchdogPlist(o:{script:string;remoteDir:string;app:string}):string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${WATCHDOG_LABEL}</string>
  <key>ProgramArguments</key><array><string>/bin/zsh</string><string>-f</string><string>${xml(o.script)}</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>APEX_REMOTE_DIR</key><string>${xml(o.remoteDir)}</string>
    <key>APEX_APP</key><string>${xml(o.app)}</string>
    <key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>/dev/null</string>
</dict>
</plist>
`
}

export interface WatchdogDeps {
  uid:number
  script:string
  rescue:string
  plist:string
  remoteDir:string
  app:string
  /** Runs launchctl and resolves with its exit code. Must not block the main process. */
  launchctl(args:string[]):Promise<number>
  read?(path:string):string | undefined
  write?(path:string,text:string,mode:number):void
  wait?(ms:number):Promise<void>
  /** Seconds since the watchdog's last check (WATCHDOG_TICK), undefined before its first one. */
  tickAge?():number | undefined
}

/** Installs or refreshes the agent. Idempotent: does nothing when the files and the loaded job are current,
 *  except restart a loaded agent that has not checked anything for 2 min (asked twice, 15 s apart, so a Mac
 *  that just woke up gives it time to tick). */
export async function ensureWatchdog(d:WatchdogDeps):Promise<'installed'|'updated'|'unchanged'|'restarted'> {
  const read=d.read ?? ((path:string)=>{try {return readFileSync(path,'utf8')} catch {return undefined}})
  const write=d.write ?? ((path:string,text:string,mode:number)=>{mkdirSync(dirname(path),{recursive:true});writeFileAtomic(path,text,{mode})})
  const wait=d.wait ?? ((ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms)))
  const files:[string,string,number][]=[[d.script,WATCHDOG_SCRIPT,0o700],[d.rescue,rescueScript({remoteDir:d.remoteDir,app:d.app,plist:d.plist}),0o700],[d.plist,watchdogPlist({script:d.script,remoteDir:d.remoteDir,app:d.app}),0o644]]
  const changed=files.filter(([path,text])=>read(path)!==text)
  for(const [path,text,mode] of changed)write(path,text,mode)
  const reload=changed.some(([path])=>path!==d.rescue)
  const job=`gui/${d.uid}/${WATCHDOG_LABEL}`
  const loaded=await d.launchctl(['print',job])===0
  if(loaded && !reload) {
    const silent=()=>(d.tickAge?.() ?? 0)>120
    if(silent()) {
      await wait(15_000)
      if(silent() && await d.launchctl(['kickstart','-k',job])===0)return 'restarted'
    }
    return changed.length?'updated':'unchanged'
  }
  if(loaded)await d.launchctl(['bootout',job])
  // bootout finishes asynchronously in launchd: retry the bootstrap briefly.
  for(let attempt=0;attempt<4;attempt++) {
    if(await d.launchctl(['bootstrap',`gui/${d.uid}`,d.plist])===0)return loaded?'updated':'installed'
    await wait(500)
  }
  throw Error('The Apex watchdog could not be loaded by launchd.')
}

/** Reads and clears the note the watchdog leaves after a restart. */
export function takeWatchdogRestart(remoteDir:string):{at:number;silentFor:number;reason:'stalled'|'gone'|'requested'|'update'|'access'|'unknown'} | null {
  const file=join(remoteDir,RESTART_MARKER)
  let text:string
  try {text=readFileSync(file,'utf8')} catch {return null}
  try {unlinkSync(file)} catch { /* Read once is enough. */ }
  try {
    const value=JSON.parse(text) as {at?:unknown;silentFor?:unknown;reason?:unknown}
    const reason=(['stalled','gone','requested','update','access'] as const).find(known=>known===value.reason) ?? 'unknown'
    return typeof value.at==='number' && typeof value.silentFor==='number'?{at:value.at,silentFor:value.silentFor,reason}:null
  } catch {return null}
}
