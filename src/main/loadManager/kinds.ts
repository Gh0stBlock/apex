import {isAbsolute,relative,resolve} from 'node:path'
import type {LoadCommandKind} from '../../shared/loadManager'

export const LOAD_COMMAND_KINDS:readonly LoadCommandKind[]=['typecheck','lint','tests','solidity','web-build','browser-tests','other-build','remote']
/** What the queue knows of a command: one place is one core of this Mac, or one thread of a machine. */
export interface LoadCommand {
  kind:LoadCommandKind
  /** Places it uses when nothing limits it, and the fewest it is worth starting with. */
  places:number
  smallest:number
  mayLeave:boolean
  /** Running it a second time changes nothing: a lost machine may be replaced silently. */
  twice:boolean
  /** One to three named files: sending it away costs more than running it. */
  small:boolean
}
/** The programs that get a wrapper. `apex-remote -- <command>` asks for a machine explicitly. */
export const LOAD_TOOLS=['node','forge','cargo','go','xcodebuild'] as const
export const LOAD_REMOTE_TOOL='apex-remote'

const SMALL_FILES=3
const NODE_VALUES=new Set(['-r','--require','--import','--loader','--experimental-loader','-C','--conditions','--env-file','--env-file-if-exists','--title','--disable-warning','--input-type'])
/** Options followed by a value that could be taken for a file or a subcommand. */
const VALUES=new Set(['-c','--config','-r','--root','--dir','--project','-p','-t','--testNamePattern','--environment','--reporter','--outputFile','--pool','--shard','--maxWorkers','--max-workers','--workers','-j','--threads','--jobs','-f','--format','--rule','--ext','--ignore-pattern','--resolve-plugins-relative-to','-o','--output-file','--max-warnings','--selectProjects','--grep','-g','-C','--manifest-path','--target-dir','--color'])
const flag=(args:readonly string[],...names:string[]):boolean=>args.some(arg=>names.includes(arg))
/** `--name value`, `--name=value` or `-j4`. Percentages and words are not numbers of places. */
function number(args:readonly string[],...names:string[]):number|undefined {
  for(let i=0;i<args.length;i++)for(const name of names) {
    const text=args[i]===name?args[i+1]:args[i].startsWith(`${name}=`)?args[i].slice(name.length+1):/^-\w$/.test(name) && args[i].startsWith(name)?args[i].slice(2):undefined
    if(text && /^[1-9]\d{0,3}$/.test(text))return Number(text)
  }
  return undefined
}
function positional(args:readonly string[]):string[] {
  const words:string[]=[]
  for(let i=0;i<args.length;i++) {
    if(VALUES.has(args[i]))i++
    else if(!args[i].startsWith('-'))words.push(args[i])
  }
  return words
}
const smallSet=(words:readonly string[]):boolean=>{
  const files=words.filter(word=>/\.(?:[cm]?[jt]sx?|vue|svelte)$/.test(word) && !/[*{?]/.test(word))
  return files.length>0 && files.length===words.length && files.length<=SMALL_FILES
}
/** The script node is about to run, after node's own options. Null when node runs no file, or watches one. */
function script(args:readonly string[]):{path:string;rest:string[]}|null {
  for(let i=0;i<args.length;i++) {
    if(NODE_VALUES.has(args[i])){i++;continue}
    if(!args[i].startsWith('-'))return {path:args[i],rest:args.slice(i+1)}
    if(/^(?:-e|-p|-pe|-c|-i|-v|-h|--eval|--print|--check|--test|--version|--help|--watch(?:-path)?(?:=.*)?)$/.test(args[i]))return null
  }
  return null
}
type NodeTool='tsc'|'eslint'|'vitest'|'jest'|'next'|'vite'|'playwright'
function nodeTool(path:string):NodeTool|null {
  const file=`/${path}`
  if(/\/(?:typescript\/(?:bin\/tsc|lib\/_?tsc\.js)|\.bin\/tsc|bin\/tsc)$/.test(file))return 'tsc'
  if(/\/(?:eslint\/bin\/eslint\.js|\.bin\/eslint|bin\/eslint)$/.test(file))return 'eslint'
  if(/\/(?:vitest\/vitest\.mjs|vitest\/dist\/cli\.js|\.bin\/vitest)$/.test(file))return 'vitest'
  if(/\/(?:jest(?:-cli)?\/bin\/jest\.js|\.bin\/jest)$/.test(file))return 'jest'
  if(/\/(?:next\/dist\/bin\/next|\.bin\/next)$/.test(file))return 'next'
  if(/\/(?:vite\/bin\/vite\.js|\.bin\/vite)$/.test(file))return 'vite'
  if(/\/(?:@playwright\/test\/cli\.js|playwright(?:-core)?\/cli\.js|\.bin\/playwright)$/.test(file))return 'playwright'
  return null
}
const command=(kind:LoadCommandKind,places:number,smallest:number,more:Partial<LoadCommand>={}):LoadCommand=>{
  const wanted=Math.max(1,places)
  return {kind,places:wanted,smallest:Math.min(Math.max(1,smallest),wanted),mayLeave:false,twice:false,small:false,...more}
}
function tests(args:readonly string[],words:readonly string[],asked:number|undefined):LoadCommand {
  const small=smallSet(words)
  return command('tests',Math.min(small?2:6,asked ?? 6),2,{mayLeave:true,twice:!flag(args,'-u','--update','--updateSnapshot') && !args.some(arg=>arg.startsWith('--update=')),small})
}
function node(args:readonly string[]):LoadCommand|null {
  const found=script(args),tool=found && nodeTool(found.path)
  if(!found || !tool)return null
  const rest=found.rest,words=positional(rest)
  // `--version`, `--help`, a watcher or a dev server is never a job with an end.
  if(flag(rest,'--version','--help','-h') || rest.some(arg=>/^--(?:watch|watchAll|ui)(?:=true)?$/.test(arg)))return null
  if(tool!=='playwright' && flag(rest,'-v'))return null
  switch(tool) {
    case 'tsc': return flag(rest,'-w','--init','--showConfig','--all','--listFilesOnly')?null:command('typecheck',2,2,{mayLeave:true,twice:true})
    case 'eslint': return flag(rest,'--stdin','--init','--print-config','--env-info','--inspect-config')?null:command('lint',2,2,{mayLeave:true,twice:!flag(rest,'--fix'),small:smallSet(words)})
    case 'vitest': {
      if(flag(rest,'-w') || /^(?:watch|dev|list|init)$/.test(words[0] ?? ''))return null
      const named=/^(?:run|bench)$/.test(words[0] ?? '')?words.slice(1):words
      return tests(rest,named,flag(rest,'--no-file-parallelism','--fileParallelism=false')?1:number(rest,'--maxWorkers','--max-workers'))
    }
    case 'jest': return flag(rest,'--listTests','--showConfig','--init','--clearCache')?null:tests(rest,words,flag(rest,'-i','--runInBand')?1:number(rest,'--maxWorkers','-w'))
    case 'next': return words[0]==='build'?command('web-build',3,3):null
    case 'vite': return words[0]==='build'?command('web-build',3,3):null
    case 'playwright': return words[0]==='test' && !flag(rest,'--list','--debug')?command('browser-tests',Math.min(6,number(rest,'--workers','-j') ?? 6),2):null
  }
}
function forge(args:readonly string[]):LoadCommand|null {
  const verb=positional(args)[0] ?? ''
  if(!/^(?:build|b|compile|test|t|coverage|snapshot)$/.test(verb) || flag(args,'-h','--help','-V','--version','-w','--watch','--list','-l','--debug') )return null
  const named=args.some(arg=>/^--(?:match-(?:test|contract|path)|mt|mc|mp)(?:=|$)/.test(arg))
  return command('solidity',Math.min(named?2:4,number(args,'-j','--threads','--jobs') ?? 4),1,{mayLeave:true,twice:true,small:named && /^t/.test(verb)})
}
function otherBuild(tool:string,args:readonly string[]):LoadCommand|null {
  if(tool==='xcodebuild') {
    if(!args.length || args.some(arg=>/^-(?:version|list|help|usage|license|showsdks|showBuildSettings|showBuildSettingsForIndex|showdestinations|showTestPlans|checkFirstLaunchStatus|runFirstLaunch|downloadPlatform|downloadAllPlatforms|exportArchive|resolvePackageDependencies)$/.test(arg)))return null
    const actions=args.filter(arg=>/^(?:build|build-for-testing|analyze|archive|test|test-without-building|install|docbuild)$/.test(arg))
    if(!actions.length && flag(args,'clean'))return null
    return command('other-build',Math.min(6,number(args,'-jobs') ?? 6),2)
  }
  const verb=positional(args).find(word=>!word.startsWith('+')) ?? ''
  if(tool==='cargo')return /^(?:build|b|test|t)$/.test(verb) && !flag(args,'-h','--help')?command('other-build',Math.min(6,number(args,'-j','--jobs') ?? 6),2):null
  return /^(?:build|test)$/.test(verb) && !flag(args,'-h','-help','--help','-n')?command('other-build',Math.min(6,number(args,'-p') ?? 6),2):null
}
/** The heavy command behind `tool args`, or null when it starts at once like any other program. */
export function loadCommand(tool:string,args:readonly string[]):LoadCommand|null {
  if(tool===LOAD_REMOTE_TOOL)return args.length?command('remote',1,1,{mayLeave:true}):null
  // What follows `--` belongs to the program being tested, not to the tool.
  const end=tool==='cargo'?args.indexOf('--'):-1,own=end<0?args:args.slice(0,end)
  if(tool==='node')return node(own)
  if(tool==='forge')return forge(own)
  return tool==='cargo' || tool==='go' || tool==='xcodebuild'?otherBuild(tool,own):null
}

export interface LoadLimit {env:Record<string,string>;args:string[]}
type OwnTool='vitest'|'jest'|'playwright'|'forge'|'cargo'
const VITEST_LIMITS=['VITEST_MAX_THREADS','VITEST_MAX_FORKS','VITEST_MIN_THREADS','VITEST_MIN_FORKS','VITEST_MAX_WORKERS']
/**
 * How the tool is told to use `places` cores: variables when it reads some, else one more argument. A value the user
 * already gave is never raised: `loadCommand` counted it, and a variable that is already set is left alone. All these
 * win over the configuration of the project: when `own` finds a limit there, nothing is added.
 */
export function loadLimit(tool:string,args:readonly string[],found:LoadCommand,places:number,set:ReadonlySet<string>=new Set(),own:(tool:OwnTool)=>boolean=()=>false):LoadLimit {
  const env:Record<string,string>={},same=[...args],count=String(Math.max(1,Math.floor(places)))
  const variables=(...names:string[]):LoadLimit=>{for(const name of names)if(!set.has(name))env[name]=count;return {env,args:same}}
  if(found.kind==='solidity')return own('forge')?{env,args:same}:variables('FOUNDRY_THREADS')
  if(tool==='cargo')return own('cargo')?{env,args:same}:variables('CARGO_BUILD_JOBS','RUST_TEST_THREADS')
  if(tool==='go')return variables('GOMAXPROCS')
  if(tool==='xcodebuild')return {env,args:number(args,'-jobs')===undefined?['-jobs',count,...same]:same}
  if(tool!=='node' || (found.kind!=='tests' && found.kind!=='browser-tests'))return {env,args:same}
  const at=args.indexOf(script(args)?.path ?? ''),which=nodeTool(args[at] ?? '')
  // Vitest 1 to 3 read the first four names, later ones the last. All or none: a minimum above the user's maximum fails.
  if(which==='vitest')return VITEST_LIMITS.some(name=>set.has(name)) || args.some(arg=>/^--(?:no-)?(?:file-?parallelism|(?:max|min)-?workers|pool-?options)/i.test(arg)) || own(which)?{env,args:same}:variables(...VITEST_LIMITS)
  if(which==='jest' && !args.some(arg=>/^(?:--max-?workers(?:=.*)?|-w.*|-i|--run-?in-?band(?:=.*)?)$/i.test(arg)) && !own(which))same.splice(at+1,0,`--maxWorkers=${count}`)
  if(which==='playwright' && !args.some(arg=>/^(?:--workers(?:=.*)?|-j.*)$/.test(arg)) && !own(which))same.splice(args.indexOf('test',at)+1,0,`--workers=${count}`)
  return {env,args:same}
}

const SECRET_NAME=/KEY|SECRET|TOKEN(?!S)|MNEMONIC|PASS|PRIV|SEED|CREDENTIAL|JWT|(?:^|_)(?:PK|PAT)(?:$|_)|(?:DATABASE|POSTGRES\w*|MYSQL|MONGO\w*|REDIS)_UR[IL]|RPC(?:_UR[IL])?$|_DSN$/i
const SECRET_OPTION=/^--?(?:[\w-]*-)?(?:private-?keys?|mnemonics?(?:-\w+)?|passwords?|secrets?|tokens?|(?:api|access)-?keys?|credentials?|keystores?|seed-phrase)(?:=|$)/i
const SECRET_VALUE=/(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])|\b(?:sk|rk|pk)[-_][\w-]{16,}|\bgh[pousr]_\w{20,}|\bgithub_pat_\w{20,}|\bAKIA[0-9A-Z]{16}\b|\beyJ[\w-]{10,}\.[\w-]{10,}\.|\bbearer\s+\S{8,}|:\/\/[^/\s:@]+:[^/\s@]+@/i
/** Services put the key in the path or after `?` of their address: `https://host/v3/<key>`, `?apikey=<key>`. */
const SECRET_ADDRESS=/:\/\/\S*(?:[?&][\w-]*(?:key|token|secret|auth|sig(?:nature)?)=|[/=](?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{20,})/i
const assigned=(arg:string):string[]=>[...arg.matchAll(/(?:^|[\s;&|"'(])([A-Za-z_]\w*)=(?=[^\s;&|])/g)].map(match=>match[1])
/** An argument that looks like a key keeps the command here: arguments travel in clear to a machine. In doubt it stays. */
export const secretArgument=(args:readonly string[]):boolean=>args.some(arg=>SECRET_OPTION.test(arg) || SECRET_VALUE.test(arg) || SECRET_ADDRESS.test(arg) || assigned(arg).some(name=>SECRET_NAME.test(name)))
/** Set in every command by the engines (`CLAUDE_CODE_MESSAGING_TOKEN`) or by a package manager. Never a key of the user. */
const engineName=(name:string):boolean=>/^(?:APEX|CLAUDE|CODEX|GEMINI|AGY|ANTIGRAVITY|npm_package)_/.test(name) && !/API_?KEY|(?:ACCESS|AUTH|OAUTH)_TOKEN/.test(name)
/** Variables set for this run whose name looks like a secret. Names only: no value ever reaches the queue. */
export function secretVariables(names:readonly string[],usual:ReadonlySet<string>):string[] {
  return names.filter(name=>SECRET_NAME.test(name) && !usual.has(name) && !engineName(name))
}
/** Git then reads another repository than the one of the folder, the only one that was judged. A git hook sets them too. */
export const otherRepository=(names:readonly string[]):boolean=>names.some(name=>/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY)$/.test(name))
/** A tool or a file outside the project (`~/.npm/_npx/...`, `../other`) does not exist on a machine. */
export function outsideProject(args:readonly string[],cwd:string,root:string):boolean {
  return args.some(arg=>{
    const path=arg.startsWith('-')?arg.slice(arg.indexOf('=')+1 || arg.length):arg
    if(path==='/dev/null' || !(isAbsolute(path) || path.startsWith('~/') || path.split('/').includes('..')))return false
    const from=relative(root,resolve(cwd,path))
    return path.startsWith('~/') || from==='..' || from.startsWith('../') || isAbsolute(from)
  })
}
