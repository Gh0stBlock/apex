export type OutputFileAction='open'|'save'|'copyImage'
const IMAGES=['png','jpg','jpeg','gif','webp','avif','svg','heic','tiff','tif','bmp']
const MEDIA=['mp4','m4v','mov','webm','mp3','m4a','wav','aac','flac','ogg']
const DOCUMENTS=['pdf','docx','xlsx','pptx','csv','tsv','txt','md','markdown','json','html','htm','xml','rtf','odt','ods','odp','epub','zip','ts','tsx','js','jsx','css','py','sql','yaml','yml','toml']
/** Active or scriptable formats: shown read-only in a text editor, never handed to their native handler. */
const AS_TEXT=['txt','md','markdown','json','html','htm','xml','svg','ts','tsx','js','jsx','css','py','sql','yaml','yml','toml']
/** Archives are only revealed in the Finder (Archive Utility would extract them on open). */
const REVEAL_ONLY=['zip']

/** Real file extension: only a trailing ":line[:col]" or "#L12" editor suffix is ignored, never "?" or "#" parts. */
function extension(value:string):string|undefined {
  const path=value.replace(/(?::\d+(?::\d+)?|#L\d+(?:C\d+)?)$/,'')
  const name=path.split('/').at(-1) ?? ''
  return /\.([a-z\d]+)$/i.exec(name)?.[1]?.toLowerCase()
}
export function outputFileKind(value:string):'image'|'video'|'document'|undefined {
  const ext=extension(value)
  if(!ext)return
  if(IMAGES.includes(ext))return 'image'
  if(MEDIA.includes(ext))return 'video'
  if(DOCUMENTS.includes(ext))return 'document'
  return
}
/**
 * How "Open" may handle a real file path: 'text' (read-only text editor), 'native' (default viewer of a passive
 * format), 'reveal' (Finder only) or undefined (refused). Judged on the real basename; "?" and "#" are refused.
 */
export function outputOpenMode(realPath:string):'text'|'native'|'reveal'|undefined {
  const name=realPath.split('/').at(-1) ?? ''
  if(!name || /[?#\u0000-\u001f\u007f]/.test(name))return
  const ext=/\.([a-z\d]+)$/i.exec(name)?.[1]?.toLowerCase()
  if(!ext || !outputFileKind(name))return
  if(REVEAL_ONLY.includes(ext))return 'reveal'
  return AS_TEXT.includes(ext)?'text':'native'
}
