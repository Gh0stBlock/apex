import {useRef,useState} from 'react'
import {api} from '../store'
import {useI18n} from '../i18n'
import {ABLITERATION_CONSOLE} from '../../../shared/abliteration'
import {EXPERIENTIAL_KEYS} from '../../../shared/experiential'
import {GROK_CONSOLE} from '../../../shared/grok'
import './abliteration.css'

export type ApiKeyEditorProvider='abliteration'|'experiential'|'grok-api'

export function AbliterationKeyInput({value,onChange,disabled=false,provider='abliteration'}:{value:string;onChange:(value:string)=>void;disabled?:boolean;provider?:ApiKeyEditorProvider}) {
  const {t}=useI18n()
  const label=provider==='experiential'?t('Clé API Experiential','Experiential API key'):provider==='grok-api'?t('Clé API xAI','xAI API key'):t('Clé API de projet Abliteration','Abliteration project API key')
  const placeholder=provider==='experiential'?'xpl_…':provider==='grok-api'?'xai-…':'ak_…'
  return <label className="api-key-field" data-jarvis="never">{label}<input className="field mono" type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder={placeholder} value={value} onChange={event=>onChange(event.target.value)} disabled={disabled}/></label>
}
export function AbliterationKeyEditor({accountId,provider='abliteration'}:{accountId:string;provider?:ApiKeyEditorProvider}) {
  const {t}=useI18n(),[key,setKey]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false)
  const pending=useRef(false)
  const save=(id:string,value:string)=>provider==='experiential'?api.setExperientialKey(id,value):provider==='grok-api'?api.setGrokKey(id,value):api.setAbliterationKey(id,value)
  const consoleUrl=provider==='experiential'?EXPERIENTIAL_KEYS:provider==='grok-api'?GROK_CONSOLE:ABLITERATION_CONSOLE
  const consoleLabel=provider==='experiential'?t('Console Experiential','Experiential console'):provider==='grok-api'?t('Console xAI','xAI Console'):t('Console Abliteration','Abliteration console')
  return <form className="api-key-editor" onSubmit={event=>{event.preventDefault();if(pending.current)return;pending.current=true;setBusy(true);setError('');setSaved(false);void save(accountId,key).then(()=>{setKey('');setSaved(true)}).catch(error=>setError(error.message)).finally(()=>{pending.current=false;setBusy(false)})}}>
    <AbliterationKeyInput value={key} onChange={setKey} disabled={busy} provider={provider}/>
    <div className="field-row"><button type="submit" className="btn small" disabled={busy || !key.trim()}>{t(busy?'Vérification…':'Enregistrer la clé',busy?'Checking…':'Save key')}</button><button type="button" className="btn small" onClick={()=>void api.openExternal(consoleUrl)}>{consoleLabel} ↗</button></div>
    {error && <p className="notice error" role="alert">{error}</p>}{saved && <p className="muted small" role="status">{t('Clé vérifiée et enregistrée.','Key verified and saved.')}</p>}
  </form>
}
