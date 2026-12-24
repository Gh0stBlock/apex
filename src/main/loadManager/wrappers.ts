import {createHash} from 'node:crypto'
import {chmodSync,existsSync,mkdirSync,readdirSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {writeFileAtomic} from '../atomicFile'
import {LOAD_REMOTE_TOOL,LOAD_TOOLS} from './kinds'
import client from './client.zsh?raw'

/** macOS cuts a socket path at 104 characters: a longer folder gets a short private one of its own. */
export function loadSocket(dir:string):string {
  const path=join(dir,'queue.sock')
  return Buffer.byteLength(path)<=100?path:join('/tmp',`apex-load-${process.getuid?.() ?? 0}-${createHash('sha256').update(dir).digest('hex').slice(0,16)}`,'q.sock')
}
const quote=(value:string):string=>`'${value.replace(/'/g,`'\\''`)}'`
/** Words without which a command of this tool is never heavy: everything else skips the queue without starting zsh. */
const HEAVY:Record<string,string>={
  // Always a path: `npx tsc` passes here first, then npx starts the real file.
  node:'*/tsc|*/tsc\\ *|*/tsc.js*|*/_tsc.js*|*/eslint|*/eslint\\ *|*/eslint.js*|*/vitest|*/vitest\\ *|*/vitest.mjs*|*/vitest/dist/cli.js*|*/jest|*/jest\\ *|*/jest.js*|*/next\\ *build*|*/vite\\ *build*|*/vite.js\\ *build*|*/playwright\\ *test*|*/cli.js\\ *test*',
  forge:'*build*|*compile*|*test*|*coverage*|*snapshot*|b|b\\ *|t|t\\ *|*\\ b|*\\ t|*\\ b\\ *|*\\ t\\ *',
  cargo:'*build*|*test*|b|b\\ *|t|t\\ *|*\\ b|*\\ t|*\\ b\\ *|*\\ t\\ *',go:'*build*|*test*',xcodebuild:'?*'
}
function wrapper(tool:string,dir:string):string {
  const bin=join(dir,'bin')
  return `#!/bin/sh
# Written by Apex (Load Manager). Starts the real ${tool}, after its turn in the queue when the command is heavy.
# Every name begins with \`_\`: one that the user also exports would reach the command with our value.
_real=
set -f; _old=$IFS; IFS=:
for _folder in $PATH; do
  # Beside a client.zsh are the scripts of another Apex: ours and its own would call each other for ever.
  if [ "$_folder" != ${quote(bin)} ] && [ -x "$_folder/${tool}" ] && [ ! -d "$_folder/${tool}" ] && [ ! -e "$_folder/../client.zsh" ]; then _real=$_folder/${tool}; break; fi
done
IFS=$_old; set +f
[ -n "$_real" ] || { echo "${tool}: command not found" >&2; exit 127; }
[ -z "$APEX_JOB" ] || exec "$_real" "$@"
case "$*" in ${HEAVY[tool]}) ;; *) exec "$_real" "$@" ;; esac
if { [ -t 0 ] && [ -t 1 ]; } || [ -e ${quote(join(dir,'off'))} ] || [ ! -r ${quote(join(dir,'client.zsh'))} ]; then exec "$_real" "$@"; fi
exec /bin/zsh -f ${quote(join(dir,'client.zsh'))} ${quote(dir)} ${quote(loadSocket(dir))} ${tool} "$_real" "$@"
`
}
/** `apex-remote -- <command>`: any command, on a machine when one has room. */
function remoteWrapper(dir:string):string {
  return `#!/bin/sh
# Written by Apex (Load Manager). Runs any command on one of the user's machines, or here when none can take it.
[ "$1" != -- ] || shift
[ $# -gt 0 ] || { echo "usage: ${LOAD_REMOTE_TOOL} -- <command> [arguments]" >&2; exit 2; }
if [ -n "$APEX_JOB" ] || [ -e ${quote(join(dir,'off'))} ] || [ ! -r ${quote(join(dir,'client.zsh'))} ]; then exec "$@"; fi
exec /bin/zsh -f ${quote(join(dir,'client.zsh'))} ${quote(dir)} ${quote(loadSocket(dir))} ${LOAD_REMOTE_TOOL} "$1" "$@"
`
}
/** Read by Claude before each command, after the user's own file when there is one. */
function claudeEnvironment(dir:string):string {
  return `# Written by Apex (Load Manager): keeps its folder first in PATH after the start of the shell.
if [ -n "$APEX_USER_ENV_FILE" ] && [ -r "$APEX_USER_ENV_FILE" ]; then . "$APEX_USER_ENV_FILE"; fi
if [ -z "$APEX_JOB" ]; then case "$PATH" in ${quote(join(dir,'bin'))}:*) ;; *) export PATH=${quote(join(dir,'bin'))}:"$PATH" ;; esac; fi
`
}
export const claudeEnvFile=(dir:string):string=>join(dir,'claude-env.sh')
/** Writes one script for each tool the login PATH really has, and removes those it no longer has. */
export function writeWrappers(dir:string,path:string,has:(file:string)=>boolean=existsSync):string[] {
  const bin=join(dir,'bin')
  mkdirSync(bin,{recursive:true,mode:0o700});chmodSync(dir,0o700);chmodSync(bin,0o700)
  writeFileAtomic(join(dir,'client.zsh'),client)
  writeFileAtomic(claudeEnvFile(dir),claudeEnvironment(dir))
  const folders=path.split(':').filter(folder=>folder && folder!==bin)
  const tools:string[]=LOAD_TOOLS.filter(tool=>folders.some(folder=>has(join(folder,tool))))
  for(const tool of tools)writeFileAtomic(join(bin,tool),wrapper(tool,dir),{mode:0o700})
  writeFileAtomic(join(bin,LOAD_REMOTE_TOOL),remoteWrapper(dir),{mode:0o700})
  for(const name of readdirSync(bin))if(name!==LOAD_REMOTE_TOOL && !tools.includes(name))rmSync(join(bin,name),{force:true,recursive:true})
  return tools
}
