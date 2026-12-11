import {useEffect,useRef,useState} from 'react'
import type {ConversationFolder} from '../../../shared/categories'
import {api} from '../store'
import {useI18n} from '../i18n'
import {IconCheck,IconX} from './icons'

export function FolderEditor({folder,onSaved,onCancel}:{folder?:ConversationFolder;onSaved:(folder:ConversationFolder)=>void;onCancel:()=>void}) {
  const {t}=useI18n(),[name,setName]=useState(folder?.name ?? ''),[error,setError]=useState(''),[pending,setPending]=useState(false)
  const input=useRef<HTMLInputElement>(null),submitting=useRef(false)
  useEffect(()=>{input.current?.focus();input.current?.select()},[])
  const save=async()=>{
    if(submitting.current || !name.trim())return
    submitting.current=true;setPending(true);setError('')
    try {onSaved(await (folder?api.renameFolder(folder.id,name):api.createFolder(name)))}
    catch(error){setError((error as Error).message)}
    finally{submitting.current=false;setPending(false)}
  }
  return <form className="folder-editor" aria-label={folder?t('Renommer le dossier','Rename folder'):t('Nouveau dossier','New folder')} onSubmit={event=>{event.preventDefault();void save()}} onKeyDown={event=>{if(event.key==='Escape' && !submitting.current){event.preventDefault();event.stopPropagation();onCancel()}}}>
    <div><input ref={input} value={name} required maxLength={64} disabled={pending} aria-label={t('Nom du dossier','Folder name')} placeholder={t('Personnel, Recherche…','Personal, Research…')} onChange={event=>setName(event.target.value)}/>
      <button type="submit" disabled={pending || !name.trim()} aria-label={t('Enregistrer le dossier','Save folder')}><IconCheck width={14} height={14}/></button>
      <button type="button" disabled={pending} aria-label={t('Annuler','Cancel')} onClick={onCancel}><IconX width={14} height={14}/></button></div>
    {error && <p role="alert">{error}</p>}
  </form>
}
