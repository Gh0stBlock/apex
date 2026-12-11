import {MAX_DOCUMENT_BYTES,MAX_MESSAGE_FILES,messageFile,type MessageFile} from '../../shared/fileAttachments'
import type {ImageFile} from './imageDrafts'
import {AttachmentDrafts} from './attachmentDrafts'

type DraftFile={key:string;name:string;size:number} & ({status:'loading'}|{status:'ready';file:MessageFile}|{status:'error';error:string})
export class FileDrafts<F extends ImageFile> extends AttachmentDrafts<DraftFile> {
  constructor(private read:(file:F)=>Promise<MessageFile>) {super()}
  async add(key:string,files:readonly F[]):Promise<void> {
    if(this.get(key).length+files.length>MAX_MESSAGE_FILES)throw new Error('Vingt fichiers maximum par message.')
    const additions:DraftFile[]=files.map(file=>({key:crypto.randomUUID(),name:file.name,size:file.size,...(file.size>MAX_DOCUMENT_BYTES?{status:'error' as const,error:'Ce fichier dépasse 50 Mo.'}:{status:'loading' as const})}))
    this.set(key,[...this.get(key),...additions])
    await Promise.all(additions.map(async(item,index)=>{
      if(item.status!=='loading')return
      let next:DraftFile
      try {const file=messageFile(await this.read(files[index]));if(!file)throw Error('Copie du fichier non confirmée.');next={...item,status:'ready',file}}
      catch(error){next={...item,status:'error',error:error instanceof Error?error.message:String(error)}}
      this.replaceLoading(key,item.key,next)
    }))
  }
}
