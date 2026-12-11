import {createHash,randomUUID} from 'node:crypto'
import {constants,createWriteStream} from 'node:fs'
import {lstat,mkdir,open,readFile,realpath,rm,writeFile} from 'node:fs/promises'
import {basename,extname,isAbsolute,join} from 'node:path'
import {Transform} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {isSensitivePath} from './sensitivePaths'
import {MAX_DOCUMENT_BYTES,MAX_MESSAGE_FILES,messageFile,type LocalMessageFile,type MessageFile} from '../shared/fileAttachments'

const MIME:Record<string,string>={pdf:'application/pdf',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',csv:'text/csv',txt:'text/plain',md:'text/markdown',json:'application/json',html:'text/html',htm:'text/html',xml:'application/xml',svg:'image/svg+xml',rtf:'application/rtf',odt:'application/vnd.oasis.opendocument.text',epub:'application/epub+zip',zip:'application/zip'}
const safeName=(path:string)=>basename(path).replace(/[\/\\\u0000-\u001f\u007f]/g,'_').slice(0,180) || 'attachment'

/** Private copies only. Nothing moves/edits the selected originals or executes imported content. */
export class FileAttachments {
  private root:string
  private verified=new Map<string,string>()
  constructor(dir:string,private protectedFiles:()=>string[]=()=>[],private protectedDirs:()=>string[]=()=>[]){this.root=join(dir,'attachments')}
  async import(paths:unknown):Promise<MessageFile[]> {
    if(!Array.isArray(paths) || !paths.length || paths.length>MAX_MESSAGE_FILES || paths.some(path=>typeof path!=='string' || !isAbsolute(path) || path.length>4096 || path.includes('\0')))throw new Error('Choisis jusqu’à 20 fichiers locaux.')
    const result:MessageFile[]=[]
    try {for(const path of paths)result.push(await this.copy(path));return result}
    catch(error){await Promise.all(result.map(file=>rm(join(this.root,file.id),{recursive:true,force:true})));throw error}
  }
  private async copy(source:string):Promise<MessageFile> {
    const path=await realpath(source)
    if(isSensitivePath(path,this.protectedFiles(),{protectedDirs:this.protectedDirs()}))throw new Error('Les fichiers de connexion et le coffre du wallet ne peuvent pas être joints.')
    // lstat before open and O_NONBLOCK: a dropped FIFO never blocks a libuv worker thread.
    const first=await lstat(path)
    if(!first.isFile())throw new Error('Dépose un fichier, pas un dossier.')
    const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK),id=randomUUID(),directory=join(this.root,id)
    try {
      const before=await file.stat()
      if(!before.isFile())throw new Error('Dépose un fichier, pas un dossier.')
      const current=await lstat(path)
      if(current.isSymbolicLink() || current.dev!==before.dev || current.ino!==before.ino || await realpath(path)!==path)throw new Error('Le fichier a changé pendant son ouverture. Dépose-le à nouveau.')
      if(before.size>MAX_DOCUMENT_BYTES)throw new Error('Ce fichier dépasse 50 Mo.')
      await mkdir(this.root,{recursive:true,mode:0o700})
      if((await lstat(this.root)).isSymbolicLink())throw new Error('Stockage des pièces jointes invalide.')
      await mkdir(join(directory,'data'),{recursive:true,mode:0o700})
      const name=safeName(source),destination=join(directory,'data',name),hash=createHash('sha256')
      let bytes=0
      const guard=new Transform({transform(chunk,_encoding,callback){bytes+=chunk.length;if(bytes>MAX_DOCUMENT_BYTES){callback(new Error('Ce fichier dépasse 50 Mo.'));return}hash.update(chunk);callback(null,chunk)}})
      await pipeline(file.createReadStream({autoClose:false}),guard,createWriteStream(destination,{flags:'wx',mode:0o600}))
      const after=await file.stat()
      if(bytes!==before.size || before.mtimeMs!==after.mtimeMs || before.ctimeMs!==after.ctimeMs)throw new Error('Le fichier a changé pendant la copie. Dépose-le à nouveau.')
      const mediaType=MIME[extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream'
      const metadata={id,name,size:bytes,mediaType,sha256:hash.digest('hex')}
      await writeFile(join(directory,'metadata.json'),JSON.stringify(metadata),{flag:'wx',mode:0o600})
      return {id,name,size:bytes,mediaType}
    }catch(error){await rm(directory,{recursive:true,force:true}).catch(()=>{});throw error}
    finally{await file.close()}
  }
  async resolve(id:string):Promise<LocalMessageFile> {
    if(typeof id!=='string' || !/^[a-f\d-]{36}$/i.test(id))throw new Error('Pièce jointe inconnue.')
    const directory=join(this.root,id),manifest=join(directory,'metadata.json'),info=await lstat(manifest)
    if(!info.isFile() || info.isSymbolicLink() || info.size>4096)throw new Error('Métadonnées de pièce jointe invalides.')
    const raw=JSON.parse(await readFile(manifest,'utf8')),metadata=messageFile(raw)
    if(!metadata || metadata.id!==id || metadata.name!==basename(metadata.name) || metadata.name==='.' || metadata.name==='..')throw new Error('Pièce jointe invalide.')
    const path=join(directory,'data',metadata.name),stored=await lstat(path)
    if(!stored.isFile() || stored.isSymbolicLink() || stored.size!==metadata.size)throw new Error('La copie de cette pièce jointe n’est plus disponible.')
    const actual=await realpath(path),root=await realpath(this.root)
    if(!actual.startsWith(root+'/'))throw new Error('Chemin de pièce jointe invalide.')
    if(typeof raw.sha256!=='string' || !/^[a-f0-9]{64}$/.test(raw.sha256))throw new Error('Empreinte de pièce jointe invalide.')
    const file=await open(actual,constants.O_RDONLY|constants.O_NOFOLLOW)
    try{
      const before=await file.stat(),stamp=`${before.dev}:${before.ino}:${before.size}:${before.mtimeMs}:${before.ctimeMs}:${raw.sha256}`
      if(before.dev!==stored.dev || before.ino!==stored.ino || before.size!==metadata.size)throw new Error('La copie de cette pièce jointe a changé.')
      if(this.verified.get(id)!==stamp){
        const hash=createHash('sha256');let bytes=0
        for await(const chunk of file.createReadStream({autoClose:false})){bytes+=chunk.length;if(bytes>MAX_DOCUMENT_BYTES)throw new Error('Pièce jointe trop volumineuse.');hash.update(chunk)}
        const after=await file.stat()
        if(hash.digest('hex')!==raw.sha256 || after.mtimeMs!==before.mtimeMs || after.ctimeMs!==before.ctimeMs || after.size!==before.size)throw new Error('La copie de cette pièce jointe a été modifiée. Dépose-la à nouveau.')
        this.verified.set(id,stamp);while(this.verified.size>512)this.verified.delete(this.verified.keys().next().value!)
      }
    }finally{await file.close()}
    return {...metadata,path:actual}
  }
  async context(files:unknown):Promise<LocalMessageFile[]> {
    if(!Array.isArray(files) || files.length>MAX_MESSAGE_FILES)throw new Error('Vingt fichiers maximum par message.')
    const unique=new Map<string,MessageFile>()
    for(const raw of files){const file=messageFile(raw);if(!file)throw new Error('Pièce jointe invalide.');unique.set(file.id,file)}
    return Promise.all([...unique.keys()].map(id=>this.resolve(id)))
  }
}
