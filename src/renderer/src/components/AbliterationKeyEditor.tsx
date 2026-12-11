import {useRef,useState} from 'react'
import {api} from '../store'
import {useI18n} from '../i18n'
import {ABLITERATION_CONSOLE} from '../../../shared/abliteration'
import {EXPERIENTIAL_KEYS} from '../../../shared/experiential'
import './abliteration.css'

export function AbliterationKeyInput({value,onChange,disabled=false,provider='abliteration'}:{value:string;onChange:(value:string)=>void;disabled?:boolean;provider?:'abliteration'|'experiential'}) {
  const {t}=useI18n()
  return <label className="api-key-field" data-jarvis="never">{provider==='experiential'?t('Clé API Experiential','Experiential API key'):t('Clé API de projet Abliteration','Abliteration project API key')}<input className="field mono" type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder={provider==='experiential'?'xpl_…':'ak_…'} value={value} onChange={event=>onChange(event.target.value)} disabled={disabled}/></label>
}
export function AbliterationKeyEditor({accountId,provider='abliteration'}:{accountId:string;provider?:'abliteration'|'experiential'}) {
  const {t}=useI18n(),[key,setKey]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false)
  const pending=useRef(false)
  return <form className="api-key-editor" onSubmit={event=>{event.preventDefault();if(pending.current)return;pending.current=true;setBusy(true);setError('');setSaved(false);void (provider==='experiential'?api.setExperientialKey(accountId,key):api.setAbliterationKey(accountId,key)).then(()=>{setKey('');setSaved(true)}).catch(error=>setError(error.message)).finally(()=>{pending.current=false;setBusy(false)})}}>
    <AbliterationKeyInput value={key} onChange={setKey} disabled={busy} provider={provider}/>
    <div className="field-row"><button type="submit" className="btn small" disabled={busy || !key.trim()}>{t(busy?'Vérification…':'Enregistrer la clé',busy?'Checking…':'Save key')}</button><button type="button" className="btn small" onClick={()=>void api.openExternal(provider==='experiential'?EXPERIENTIAL_KEYS:ABLITERATION_CONSOLE)}>{provider==='experiential'?t('Console Experiential','Experiential console'):t('Console Abliteration','Abliteration console')} ↗</button></div>
    {error && <p className="notice error" role="alert">{error}</p>}{saved && <p className="muted small" role="status">{t('Clé vérifiée et enregistrée.','Key verified and saved.')}</p>}
  </form>
}
