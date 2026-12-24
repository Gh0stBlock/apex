# Written by Apex (Load Manager). Asks the queue for a turn, then becomes the command, or follows it on a machine.
# client.zsh <folder> <socket> <tool> <real program> <arguments>
# The rule above all: never change the result of a command. In doubt, it runs here, now.
# Every name begins with `_`: one that the user also exports would reach the command with our value.
emulate -R zsh
setopt extended_glob
_folder=$1 _socket=$2 _tool=$3 _real=$4; shift 4
typeset -a _args _own _ready _adds _sets
_args=("$@") _own=("$@")
[[ $_tool == apex-remote ]] && _own=("${(@)_args[2,-1]}")
_ready=("${_own[@]}")
zmodload zsh/net/socket zsh/system zsh/parameter zsh/datetime 2>/dev/null || exec "$_real" "${_own[@]}"

typeset -i _fd=-1 _told=0 _again=0 _stopped=0 _child=0
# Process of the engine that asked: when it is gone, nobody reads the result any more.
typeset -i _engine=0
typeset -i _began=$EPOCHSECONDS _heard=$EPOCHSECONDS _joined=$EPOCHSECONDS _limit=${APEX_LOAD_ALONE_AFTER:-45}
_job= _asked= _kind= _why= _buffer= _line=
# Read once: what the queue sets later is not a choice of the user.
_names=${(k)parameters[(R)*export*]}
trap '' PIPE

shut() { (( _fd >= 0 )) && { exec {_fd}>&- } 2>/dev/null; _fd=-1 _buffer= }
send() { (( _fd >= 0 )) && print -r -u $_fd -- "$1" 2>/dev/null }
escape() { REPLY=${1//\%/%25}; REPLY=${REPLY//$'\n'/%0A}; REPLY=${REPLY//$'\r'/%0D} }
say() { print -r -u 2 -- "[apex] $1" }

# The program takes our place: same process, so its output, its signals and its exit code are its own.
become() {
  # Nothing else is reset: a command started with `nohup` still ignores the end of its terminal.
  shut; trap - PIPE
  exec "$@"
}
here() { become /usr/bin/nice -n 10 "$_real" "${_ready[@]}" }

# 0 connected, 1 nobody answers, 2 a sandbox forbids it
connect() {
  # A folder in /tmp is anyone's to create first: a queue that is not ours is never told anything.
  [[ -e $_socket ]] && ! [[ -O $_socket && -O ${_socket:h} ]] && return 2
  if zsocket "$_socket" 2>/dev/null; then
    _fd=$REPLY _joined=$EPOCHSECONDS
    ask >&$_fd 2>/dev/null
    return 0
  fi
  [[ "$(LC_ALL=C; zsocket "$_socket" 2>&1)" == *(not permitted|denied)* ]] && return 2
  return 1
}
ask() {
  local _arg
  print -r -- "apex 1"
  print -r -- "pid $$"
  print -r -- "tool $_tool"
  escape "$PWD"; print -r -- "cwd $REPLY"
  [[ -z $_job ]] || print -r -- "job $_job $_asked $_again"
  escape "$APEX_CONVERSATION"; print -r -- "conversation $REPLY"
  escape "$CODEX_THREAD_ID"; print -r -- "thread $REPLY"
  [[ $APEX_PLACE != mac ]] || print -r -- "stay"
  print -r -- "names $_names"
  for _arg in "${_args[@]}"; do escape "$_arg"; print -r -- "arg $REPLY"; done
  print -r -- "end"
}
# The end of a command sent away. A queue that restarted meanwhile hears it on a new connection.
tell() {
  send "$1" && return
  shut
  zsocket "$_socket" 2>/dev/null || return
  _fd=$REPLY
  send "tell $_job $1"
}
# Applies what the queue answered to the arguments and to the environment.
share() {
  local _item
  typeset -a _parts
  _ready=("${_own[@]}")
  for _item in "${_sets[@]}"; do [[ $_item == [A-Z_]##=<-> ]] && export "$_item"; done
  for _item in "${_adds[@]}"; do
    _parts=("${(@s: :)_item}")
    _ready=("${(@)_ready[1,_parts[1]]}" "$_parts[2]" "${(@)_ready[_parts[1]+1,-1]}")
  done
  _adds=() _sets=()
}

wanted() { (( ! _engine )) || kill -0 $_engine 2>/dev/null || { shut; exit 143 } }

notice() {
  (( _told || EPOCHSECONDS - _began < ${APEX_LOAD_TELL_AFTER:-10} )) || [[ -z $_why ]] && return
  _told=1; say "Waiting for room ($_why). It starts by itself, do not start it again."
}

# Nobody answered for 45 s: the commands of every conversation share one lock and run here one at a time.
alone() {
  local _lock=$_folder/alone.lock
  { : >> "$_lock" } 2>/dev/null || here
  while true; do
    # The module was switched off: nothing waits any more, not even for another command.
    [[ ! -e $_folder/off ]] || here
    wanted
    zsystem flock -e -t 2 "$_lock" 2>/dev/null
    case $? in
      0) break ;;
      2) connect; case $? in 0) return ;; 2) break ;; esac
         _why=${_why:-this Mac is busy}; notice ;;
      *) here ;;
    esac
  done
  wanted
  # For the queue, when it comes back: this one runs, and it did not start it. Without its arguments, that may hold a key.
  [[ -e $_folder/off ]] || { { _args=(); ask; print -r -- "kind $_kind" } >| "$_folder/alone" } 2>/dev/null
  # Only what can never ask for more than the project does: nobody read its configuration here.
  [[ -n $GOMAXPROCS ]] || export GOMAXPROCS=2
  export APEX_JOB=alone-$$
  here
}

# <program> <tab> <machine> <tab> <places> <tab> <may run twice> <tab> <result file>
away() {
  local _program=$1 _machine=$2 _places=$3 _twice=$4 _result=$5 _text=
  typeset -i _code=0
  typeset -a _line
  if [[ $_tool == apex-remote ]]; then _line=("${_args[1]}" "${_ready[@]}"); else _line=("$_tool" "${_ready[@]}"); fi
  [[ -x $_program ]] || { tell "back 127"; return }
  rm -f -- "$_result"
  APEX_JOB=$_job "$_program" run --job "$_job" --machine "$_machine" --places "$_places" --result "$_result" -- "${_line[@]}" <&0 &
  _child=$!
  trap '_stopped=143; kill -TERM $_child 2>/dev/null' TERM
  trap '_stopped=130; kill -TERM $_child 2>/dev/null' INT
  trap '_stopped=129; kill -HUP $_child 2>/dev/null' HUP
  # Started in the background, it may ignore an interruption: it is asked to stop instead. A signal interrupts `wait` before the end of the child.
  while kill -0 $_child 2>/dev/null; do wait $_child; _code=$?; done
  trap - TERM INT HUP
  _child=0 _heard=$EPOCHSECONDS
  [[ -r $_result ]] && _text=$(<"$_result")
  rm -f -- "$_result"
  # Only the report of the far side says what happened: a broken connection also ends with an exit code.
  if [[ $_text =~ '"finished"[[:space:]]*:[[:space:]]*true' ]]; then
    [[ $_text =~ '"exit"[[:space:]]*:[[:space:]]*(-?[0-9]+)' ]] && _code=$match[1]
    (( _code < 0 )) && _code=$(( 128 - _code ))
    tell "done $_code"; shut; exit $_code
  fi
  if (( _stopped )); then tell "stopped"; shut; exit $_stopped; fi
  if [[ $_text =~ '"started"[[:space:]]*:[[:space:]]*false' ]]; then tell "back $_code"; return; fi
  if [[ $_twice == 1 ]] && (( ! _again )); then
    _again=1
    say "The machine was lost while this ran. It runs once more, elsewhere."
    tell "again"; return
  fi
  tell "lost"; shut
  say "The machine was lost while this ran. It may have finished there. Files on this Mac were not changed. Not run again: run it again only if twice is harmless."
  exit 76
}

while true; do
  wanted
  if (( _fd < 0 )); then
    connect
    case $? in
      1) if [[ -e $_folder/off ]] || (( EPOCHSECONDS - _heard >= _limit )); then alone; else sleep 1; fi; continue ;;
      2) export APEX_JOB=direct; here ;;
    esac
  fi
  notice
  _chunk=
  sysread -i $_fd -t $(( _told ? 5 : 1 )) _chunk 2>/dev/null
  case $? in
    0) _buffer+=$_chunk _heard=$EPOCHSECONDS ;;
    4) # It is there but says nothing: as good as absent.
       if (( EPOCHSECONDS - _heard >= _limit && EPOCHSECONDS - _joined >= _limit )); then shut; alone; fi
       continue ;;
    *) shut
       if (( EPOCHSECONDS - _heard >= _limit )); then alone; else sleep 1; fi
       continue ;;
  esac
  while [[ $_buffer == *$'\n'* ]]; do
    _line=${_buffer%%$'\n'*} _buffer=${_buffer#*$'\n'}
    case $_line in
      direct) become "$_real" "${_own[@]}" ;;
      gone) shut; exit 143 ;;
      queued\ *) _job=${${(s: :)_line}[2]} _asked=${${(s: :)_line}[3]}
         (( ${${(s: :)_line}[4]:-0} )) && _engine=${${(s: :)_line}[4]}
         _kind=${${(s: :)_line}[5]} ;;
      engine\ <->) _engine=${_line#engine } ;;
      wait\ *) _why=${_line#wait } ;;
      env\ *) _sets+=("${_line#env }") ;;
      add\ *) _adds+=("${_line#add }") ;;
      mac) share; export APEX_JOB=$_job; path=("${(@)path:#$_folder/bin}"); here ;;
      remote$'\t'*) share; away "${(@s:	:)${_line#remote	}}"; break ;;
    esac
  done
done
