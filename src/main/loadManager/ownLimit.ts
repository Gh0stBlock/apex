import {readFileSync,readdirSync,statSync} from 'node:fs'
import {homedir} from 'node:os'
import {dirname,join,resolve} from 'node:path'

/** Files where a project says how much its tool may do at once, and the words it says it with. */
interface Place {files:RegExp;words:RegExp}
const SCRIPT='\\.(?:[cm]?[jt]s|json)$'
const VITEST:Place={files:RegExp(`^(?:vitest\\.(?:config|workspace|projects)|vite\\.config)${SCRIPT}`),words:/fileParallelism|(?:max|min)(?:Workers|Forks|Threads)|single(?:Fork|Thread)|\b(?:projects|workspace)\s*[:(]/}
const JEST:Place={files:RegExp(`^(?:jest\\.config${SCRIPT}|package\\.json$)`),words:/maxWorkers/}
const PLAYWRIGHT:Place={files:RegExp(`^playwright\\.config${SCRIPT}`),words:/\bworkers\b/}
const FORGE:Place={files:/^foundry\.toml$/,words:/^\s*(?:threads|jobs)\s*=/m}
const CARGO:Place={files:/^config(?:\.toml)?$/,words:/RUST_TEST_THREADS|^\s*jobs\s*=/m}
const FILES=40,LEVELS=16
const SPECIFIER=/\b(?:from|import|require|extends|preset)\b[\s:([]*['"`](\.{1,2}\/[^'"`]+)['"`]/g
const kind=(path:string):'file'|'folder'|null=>{try{const found=statSync(path);return found.isDirectory()?'folder':found.isFile()?'file':null}catch{return null}}
const option=(args:readonly string[],names:RegExp):string[]=>args.flatMap((arg,i)=>{
  const at=arg.indexOf('='),name=at<0?arg:arg.slice(0,at)
  return names.test(name)?[at<0?args[i+1] ?? '':arg.slice(at+1)]:[]
}).filter(Boolean)

/**
 * True when the project decides itself how many tests run together, or when that cannot be read. What the queue adds
 * wins over a configuration: a suite that shares one database and runs its files one at a time would then fail.
 * A limit that comes from an installed package is not seen.
 */
export function ownLimit(tool:'vitest'|'jest'|'playwright'|'forge'|'cargo',args:readonly string[],cwd:string):boolean {
  const {files,words}={vitest:VITEST,jest:JEST,playwright:PLAYWRIGHT,forge:FORGE,cargo:CARGO}[tool],seen=new Set<string>()
  const read=(file:string):boolean=>{
    if(seen.has(file))return false
    if(seen.add(file).size>FILES)return true
    let text:string
    try{text=readFileSync(file,'utf8')}catch{return true}
    if(words.test(text))return true
    if(file.endsWith('.toml') || file.endsWith('.json'))return false
    for(const [,name] of text.matchAll(SPECIFIER)) {
      const path=resolve(dirname(file),name),stem=path.replace(/\.[cm]?js$/,'')
      const found=[path,...['ts','mts','cts','js','mjs','cjs','json'].flatMap(end=>[`${stem}.${end}`,join(path,`index.${end}`)])].find(one=>kind(one)==='file')
      if(!found || read(found))return true
    }
    return false
  }
  const folder=(path:string):boolean=>{
    let names:string[]
    try{names=readdirSync(path)}catch{return false}
    return names.some(name=>files.test(name) && kind(join(path,name))==='file' && read(join(path,name)))
  }
  const roots=[cwd]
  if(tool==='cargo')roots.push(...option(args,/^--manifest-path$/).map(path=>dirname(resolve(cwd,path))))
  else {
    // A configuration named by the command, a file or the folder that holds it.
    for(const path of option(args,/^(?:-c|--config|--config-path)$/).map(value=>resolve(cwd,value)))if(kind(path)==='folder')roots.push(path);else if(read(path))return true
    roots.push(...option(args,/^(?:-r|--root|--root-?[dD]ir|--dir)$/).map(value=>resolve(cwd,value)))
  }
  for(const root of roots) {
    // These tools look for their configuration from the folder up. The top of the repository ends the search.
    let at=root
    for(let level=0;level<LEVELS;level++) {
      if(folder(tool==='cargo'?join(at,'.cargo'):at))return true
      if(kind(join(at,'.git')) || dirname(at)===at)break
      at=dirname(at)
    }
  }
  return tool==='cargo' && folder(process.env.CARGO_HOME ?? join(homedir(),'.cargo'))
}
