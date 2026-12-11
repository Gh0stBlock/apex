// Text folding, number normalization, wake word and the speech filter (spec 5.1, 5.6, 5.8, 5.11).

const UNITS:Record<string,number>={zero:0,un:1,une:1,deux:2,trois:3,quatre:4,cinq:5,six:6,sept:7,huit:8,neuf:9,dix:10}

/** Lowercase, accents removed, punctuation to spaces, numbers normalized ("cinq virgule deux" -> "5.2"). */
export function fold(value:string):string {
  let text=value.normalize('NFD').replace(/\p{Diacritic}/gu,'').toLowerCase()
    .replace(/[’'`]/g,' ')
  // Decimal numbers written with digits: "5,2", "5.2", "5 point 2", "5 virgule 2".
  text=text.replace(/(\d+)\s*(?:,|\.|\bpoint\b|\bvirgule\b)\s*(\d+)/g,'$1.$2')
  // Spelled numbers: "cinq virgule deux", "cinq point deux", "cinq deux" after a model family.
  const unit=Object.keys(UNITS).join('|')
  text=text.replace(new RegExp(`\\b(${unit}|\\d+)\\s+(?:virgule|point)\\s+(${unit}|\\d+)\\b`,'g'),(_m,a:string,b:string)=>`${UNITS[a] ?? a}.${UNITS[b] ?? b}`)
  text=text.replace(/\b(un|1)\s*(?:million|m)\b/g,'1m')
  text=text.replace(/[^\p{L}\p{N}.]+/gu,' ')
  // Keep a dot only between digits.
  text=text.replace(/\.(?!\d)|(?<!\d)\./g,' ')
  // Spelled single digits after a family name: "fable cinq deux" -> "fable 5.2", "opus cinq" -> "opus 5".
  text=text.replace(new RegExp(`\\b(fable|opus|sonnet|haiku|gpt)\\s+(${unit}|\\d+)(?:\\s+(${unit}|\\d))?\\b`,'g'),(_m,family:string,a:string,b?:string)=>{
    const major=UNITS[a] ?? a,minor=b===undefined?undefined:UNITS[b] ?? b
    return minor===undefined?`${family} ${major}`:`${family} ${major}.${minor}`
  })
  text=text.replace(/\b(\d+)\s+(\d)\b(?=\s*(?:$|[a-z]))/g,(match,a:string,b:string,offset:number,all:string)=>/(?:fable|opus|sonnet|haiku|gpt)\s*$/.test(all.slice(0,offset))?`${a}.${b}`:match)
  return text.replace(/\s+/g,' ').trim()
}

export const WAKE_ALIASES=['jarvis','jarvi','jarviss','charvis','djarvis','jarvie','jarvys','jary','jar vis']
const SINGLE=new Set(WAKE_ALIASES.filter(alias=>!alias.includes(' ')))
const GREETINGS=new Set(['ok','okay','hey','he','dis','allez','bon','alors','euh'])

/**
 * Finds the wake word within the first three words of the raw transcript. Returns the original text
 * after it (accents and case kept), or null when the utterance is not addressed to Jarvis. Only
 * greetings may come before it.
 */
export function stripWake(value:string):string|null {
  const words=value.trim().split(/\s+/).filter(Boolean)
  const folded=words.map(word=>fold(word))
  for(let index=0;index<Math.min(3,words.length);index++) {
    const token=folded[index]
    let consumed=0
    if(SINGLE.has(token))consumed=1
    else if(token==='jar' && folded[index+1]==='vis')consumed=2
    else if(token==='jar vis')consumed=1
    if(consumed) {
      if(folded.slice(0,index).some(word=>word && !GREETINGS.has(word)))return null
      return words.slice(index+consumed).join(' ').replace(/^[\s,!:;.\-]+/,'').trim()
    }
    if(token && !GREETINGS.has(token))return null
  }
  return null
}

/** Shortens a title for speech: emojis and punctuation removed, at most four words, "PR #123" kept. */
export function speechTitle(title:string):string {
  const cleaned=title.replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu,'').replace(/https?:\/\/\S+/g,'')
    .replace(/[^\p{L}\p{N}#'’\s-]+/gu,' ').replace(/\s+/g,' ').trim()
  const words=cleaned.split(' ').filter(Boolean)
  const pr=cleaned.match(/PR\s*#\d+/i)?.[0]
  let short=words.slice(0,4).join(' ')
  if(pr && !short.includes(pr))short=`${words.slice(0,2).join(' ')} ${pr}`.trim()
  return short || 'Conversation'
}

const SECRET=/\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|xox[abpr]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{10,}|0x[a-fA-F0-9]{40,})\b/g

/** Every spoken line passes here: no URL, path, code span, long token or secret. Empty result -> fallback. */
export function filterSpeech(value:string,fallback='terminé'):string {
  let text=value.replace(/```[\s\S]*?```/g,' ').replace(/`[^`]*`/g,' ')
    .replace(/\b(?:https?|ftp|file|apex):\/\/\S+/gi,' ').replace(/\bwww\.\S+/gi,' ')
    .replace(SECRET,' ')
    .replace(/(?:^|\s)(?:~|\.{1,2})?\/[^\s]+/g,' ')
    .replace(/\b[\w.-]+\/[\w./-]+/g,' ')
    .replace(/\S{25,}/g,' ')
    .replace(/[<>{}[\]|\\^*_#~]/g,' ')
    .replace(/\s+/g,' ').trim()
  text=text.replace(/^[,.;:\s]+/,'')
  if(!/[\p{L}\p{N}]/u.test(text))return fallback
  return text.slice(0,600)
}

/** Share of folded tokens of `heard` that also appear in `spoken` (echo rule, spec 6.1). */
export function echoOverlap(heard:string,spoken:string):number {
  const a=fold(heard).split(' ').filter(Boolean),b=new Set(fold(spoken).split(' ').filter(Boolean))
  if(!a.length || !b.size)return 0
  return a.filter(token=>b.has(token)).length/a.length
}
