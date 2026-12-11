import type {MessageFile} from '../../../shared/fileAttachments'
import {fileSizeLabel} from '../../../shared/fileAttachments'
import {api,toast} from '../store'
import {useI18n} from '../i18n'
import {IconDocument,IconFolder} from './icons'

export function FileCards({files}:{files:MessageFile[]}) {
  const {t}=useI18n()
  return <div className="message-files">{files.map(file=><div className="message-file" key={file.id}>
    <button type="button" className="message-file-preview" title={`${t('Aperçu','Preview')} : ${file.name}`} aria-label={`${t('Aperçu','Preview')} ${file.name}`} onClick={()=>void api.previewFile(file.id).catch(error=>toast(error.message))}><IconDocument width={18} height={18}/><span><strong>{file.name}</strong><small>{fileSizeLabel(file.size)} · {t('Aperçu','Preview')}</small></span></button>
    <button type="button" className="icon-button" title={t('Afficher dans le Finder','Show in Finder')} aria-label={`${t('Afficher dans le Finder','Show in Finder')} ${file.name}`} onClick={()=>void api.revealFile(file.id).catch(error=>toast(error.message))}><IconFolder width={14} height={14}/></button>
  </div>)}</div>
}
