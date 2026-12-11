import * as nodeFs from 'node:fs'
import {basename,dirname,join,resolve} from 'node:path'
import {randomUUID} from 'node:crypto'
import {pipeline} from 'node:stream/promises'
import {fileToReveal,openRegularFile} from './localFiles'
import {outputFileKind,outputOpenMode,type OutputFileAction} from '../shared/outputFiles'
import {isSensitivePath} from './sensitivePaths'

const fs:typeof nodeFs=process.versions.electron?require('original-fs'):nodeFs
interface Deps {savePath:(name:string)=>Promise<string|null>;open:(path:string,asText?:boolean)=>Promise<void>;reveal?:(path:string)=>void;copyImage:(bytes:Buffer)=>void|Promise<void>;imageBytes:(path:string)=>Promise<Buffer>;protectedFiles?:()=>string[];protectedDirs?:()=>string[]}
/** User-triggered output actions. Native save chooser, streamed private copy, original never overwritten. */
export class OutputFiles {
  constructor(private deps:Deps){}
  async action(value:unknown,action:OutputFileAction):Promise<boolean> {
    if(!['open','save','copyImage'].includes(action))throw Error('Action de fichier invalide.')
    const path=await fs.promises.realpath(fileToReveal(value)),kind=outputFileKind(path)
    if(!kind)throw Error('Ce format n’est pas pris en charge ici. Utilise le Finder.')
    const protectedPath=(path:string)=>isSensitivePath(path,this.deps.protectedFiles?.() ?? [],{protectedDirs:this.deps.protectedDirs?.() ?? []})
    if(protectedPath(path))throw Error('Ce fichier de connexion ne peut pas être utilisé comme résultat généré.')
    // Judged on the real file name: "report.pdf#x.terminal" is a .terminal file, never a PDF.
    const mode=action==='open'?outputOpenMode(path):undefined
    if(action==='open' && !mode)throw Error('Ce format ne peut pas être ouvert ici. Utilise le Finder.')
    const source=await openRegularFile(path,fs.promises,fs.constants)
    let temporary:string|undefined
    try {
      const before=await source.stat()
      if(!before.isFile() || before.size>2*1024*1024*1024)throw Error('Choisis un fichier de moins de 2 Go.')
      const unchanged=async()=>{const now=await source.stat(),current=await fs.promises.stat(path);if(now.size!==before.size || now.mtimeMs!==before.mtimeMs || current.dev!==before.dev || current.ino!==before.ino || await fs.promises.realpath(fileToReveal(value))!==path)throw Error('Le fichier a changé. Réessaie depuis le résultat actualisé.')}
      if(action==='open'){
        await unchanged()
        if(mode==='reveal'){if(!this.deps.reveal)throw Error('Ce format ne peut pas être ouvert ici. Utilise le Finder.');this.deps.reveal(path)}
        else if(mode==='text')await this.deps.open(path,true)
        else await this.deps.open(path)
        return true
      }
      if(action==='copyImage') {
        if(kind!=='image')throw Error('Choisis une image à copier.')
        const bytes=await this.deps.imageBytes(path);await unchanged();await this.deps.copyImage(bytes);return true
      }
      const selected=await this.deps.savePath(basename(path))
      if(!selected)return false
      const choice=resolve(selected),destination=join(await fs.promises.realpath(dirname(choice)),basename(choice))
      if(protectedPath(destination))throw Error('Ce fichier de connexion ne peut pas être remplacé par un résultat généré.')
      if(destination===path)throw Error('Choisis un autre emplacement pour conserver l’original.')
      const existing=await fs.promises.stat(destination).catch(()=>undefined)
      if(existing?.dev===before.dev && existing.ino===before.ino)throw Error('Choisis un autre emplacement pour conserver l’original.')
      await unchanged()
      temporary=join(dirname(destination),`.apex-copy-${randomUUID()}`)
      await pipeline(source.createReadStream({autoClose:false,start:0,end:Math.max(0,before.size-1)}),fs.createWriteStream(temporary,{flags:'wx',mode:0o600}))
      await unchanged()
      await fs.promises.rename(temporary,destination);temporary=undefined
      return true
    }finally{await source.close();if(temporary)await fs.promises.rm(temporary,{force:true}).catch(()=>{})}
  }
}
