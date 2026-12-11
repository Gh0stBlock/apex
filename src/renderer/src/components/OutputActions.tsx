import {useRef,useState} from 'react'
import {api,toast} from '../store'
import {useI18n} from '../i18n'
import {outputFileKind,type OutputFileAction} from '../../../shared/outputFiles'
import {IconCopy,IconDownload,IconExternal} from './icons'
import './output-actions.css'
export function OutputActions({target,image=false}:{target:string;image?:boolean}) {
  const {t}=useI18n(),[busy,setBusy]=useState(false),pending=useRef(false)
  if(!outputFileKind(target))return null
  const name=target.split('/').at(-1) ?? target
  const run=async(action:OutputFileAction)=>{
    if(pending.current)return
    pending.current=true;setBusy(true)
    try {const done=await api.outputFileAction(target,action);if(done && action!=='open')toast(action==='copyImage'?t('Image copiée.','Image copied.'):t('Copie enregistrée.','Copy saved.'),'info')}
    catch(error){toast((error as Error).message)}finally{pending.current=false;setBusy(false)}
  }
  return <span className="output-actions" data-jarvis="never" role="group" aria-label={`${t('Actions sur','Actions for')} ${name}`} onClick={event=>event.stopPropagation()}>
    {image && <button type="button" disabled={busy} title={t('Copier l’image','Copy image')} aria-label={`${t('Copier l’image','Copy image')} ${name}`} onClick={()=>void run('copyImage')}><IconCopy width={13} height={13}/></button>}
    <button type="button" disabled={busy} title={t('Enregistrer une copie','Save a copy')} aria-label={`${t('Enregistrer une copie de','Save a copy of')} ${name}`} onClick={()=>void run('save')}><IconDownload width={13} height={13}/></button>
    <button type="button" disabled={busy} title={t('Ouvrir le fichier original','Open original file')} aria-label={`${t('Ouvrir le fichier original','Open original file')} ${name}`} onClick={()=>void run('open')}><IconExternal width={13} height={13}/></button>
  </span>
}
