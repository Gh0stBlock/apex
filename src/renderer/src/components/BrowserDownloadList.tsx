import type {BrowserDownload,BrowserDownloadAction} from '../../../shared/browserControls'
import {useI18n} from '../i18n'
const size=(value:number)=>value>=1048576?`${(value/1048576).toFixed(1)} MB`:`${Math.round(value/1024)} KB`
export function BrowserDownloadList({downloads,action}:{downloads:BrowserDownload[];action:(id:string,action:BrowserDownloadAction)=>void}) {
  const {t}=useI18n()
  if(!downloads.length)return null
  return <details className="browser-downloads" open><summary>{t('Téléchargements','Downloads')} · {downloads.length}</summary><ul>{downloads.map(download=><li key={download.id}>
    <div className="browser-download-description"><strong title={download.name}>{download.name}</strong><span role="status">{download.state==='completed'?t('Terminé','Complete'):download.state==='cancelled'?t('Annulé','Cancelled'):download.state==='failed'?t('Échec','Failed'):download.paused?t('En pause','Paused'):download.state==='interrupted'?t('Interrompu','Interrupted'):size(download.received)}{download.state==='progressing' && download.total>0?` / ${size(download.total)}`:''}</span>
    {download.state==='progressing' && download.total>0 && <progress aria-label={`${t('Téléchargement','Downloading')} ${download.name}`} value={download.received} max={download.total}/>}</div>
    {download.state==='progressing' || download.state==='interrupted'?<><button type="button" onClick={()=>action(download.id,download.paused || download.state==='interrupted'?'resume':'pause')}>{download.paused || download.state==='interrupted'?t('Reprendre','Resume'):t('Pause','Pause')}</button><button type="button" onClick={()=>action(download.id,'cancel')}>{t('Annuler','Cancel')}</button></>:<>
      {download.state==='completed' && <><button type="button" onClick={()=>action(download.id,'open')}>{t('Ouvrir','Open')}</button><button type="button" onClick={()=>action(download.id,'reveal')}>Finder</button></>}
      <button type="button" aria-label={`${t('Masquer','Dismiss')} ${download.name}`} onClick={()=>action(download.id,'dismiss')}>×</button>
    </>}
  </li>)}</ul></details>
}
