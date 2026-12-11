export interface LocalMediaPreview {url:string;kind:'image'|'video';name:string;mediaType:string;size:number;width?:number;height?:number}
const TYPES:Record<string,{kind:LocalMediaPreview['kind'];mediaType:string}>={
  png:{kind:'image',mediaType:'image/png'},jpg:{kind:'image',mediaType:'image/jpeg'},jpeg:{kind:'image',mediaType:'image/jpeg'},
  gif:{kind:'image',mediaType:'image/gif'},webp:{kind:'image',mediaType:'image/webp'},avif:{kind:'image',mediaType:'image/avif'},svg:{kind:'image',mediaType:'image/svg+xml'},
  mp4:{kind:'video',mediaType:'video/mp4'},m4v:{kind:'video',mediaType:'video/mp4'},webm:{kind:'video',mediaType:'video/webm'},mov:{kind:'video',mediaType:'video/quicktime'}
}
/** Classify explicit local references only. Native code resolves and validates their actual contents. */
export function localMediaType(target:string):typeof TYPES[string]|undefined {
  let path=target
  if(/^file:/i.test(path)){try{path=decodeURIComponent(new URL(path).pathname)}catch{return undefined}}
  const ext=/\.([a-z\d]+)(?::\d+(?::\d+)?|#L\d+(?:C\d+)?)?$/i.exec(path)?.[1]?.toLowerCase()
  return ext?TYPES[ext]:undefined
}
