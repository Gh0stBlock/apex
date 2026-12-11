// Generic "clique sur <libellé>" (spec 5.10). Never synthesizes keyboard events.
import {fold} from '../../../shared/jarvis/fold'

const ROLES='button,[role="button"],[role="menuitem"],[role="tab"],a[href],[role="link"],input[type="checkbox"],[role="checkbox"]'
const LEXICON=/\b(?:supprim\w*|effac\w*|retir\w*|deconnect\w*|revoqu\w*|reinitialis\w*|pa(?:ie|yer)\w*|achet\w*|install\w*|mettre a jour|mets a jour|quitt\w*|autoris\w*|approuv\w*|toujours|delete|remove|sign out|log out|logout|revoke|reset|pay|buy|install|update|quit|allow|approve|always)\b/

export function clickLabel(element:Element):string {
  const aria=element.getAttribute('aria-label')
  const text=(element.textContent ?? '').replace(/\s+/g,' ').trim()
  const title=element.getAttribute('title')
  return (aria || text || title || '').slice(0,120)
}

function excluded(element:Element):boolean {
  if(element.closest('[data-jarvis="never"],[inert],[hidden],[aria-hidden="true"],.composer-settings,[role="listbox"],[role="dialog"],.modal-backdrop,.setup-wizard,.jarvis-bar'))return true
  if(element.matches('[role="option"],[role="switch"],[data-jarvis-action="composer-send"],.send'))return true
  if(element.closest('[role="switch"]'))return true
  if((element as HTMLButtonElement).disabled || element.getAttribute('aria-disabled')==='true')return true
  const label=fold(clickLabel(element)+' '+(element.getAttribute('title') ?? ''))
  if(LEXICON.test(label))return true
  return false
}

function visible(element:Element,view:Window):boolean {
  const rect=element.getBoundingClientRect()
  // jsdom reports zero rects: an element is visible unless styled hidden.
  const style=view.getComputedStyle(element)
  if(style.display==='none' || style.visibility==='hidden')return false
  if(rect.width===0 && rect.height===0 && !(view.navigator.userAgent.includes('jsdom')))return false
  return rect.bottom>=0 && rect.top<=(view.innerHeight || 10000)
}

/** Re-check right before a deferred click: the page may have changed since the choice was offered. */
export function clickAllowed(element:Element):boolean {
  const view=element.ownerDocument?.defaultView
  return element.isConnected && !!view && !excluded(element) && visible(element,view)
}

/** Candidates whose label matches the spoken one; decisive when exactly one is best. */
export function findClickTargets(root:Document,spoken:string):Element[] {
  const query=fold(spoken)
  if(!query)return []
  const view=root.defaultView ?? window
  const all=Array.from(root.querySelectorAll(ROLES)).filter(element=>!excluded(element) && visible(element,view) && clickLabel(element))
  const exact=all.filter(element=>fold(clickLabel(element))===query)
  if(exact.length)return exact
  const words=query.split(' ')
  const partial=all.filter(element=>{const label=fold(clickLabel(element));return words.every(word=>label.split(' ').some(token=>token===word || (word.length>=4 && token.startsWith(word))))})
  return partial
}

/** True when a lexicon word or a "never" control is what the user asked for (refused, not "not found"). */
export function refusedClick(root:Document,spoken:string):boolean {
  const query=fold(spoken)
  if(LEXICON.test(query))return true
  return Array.from(root.querySelectorAll('[data-jarvis="never"]')).some(element=>{
    const label=fold(clickLabel(element))
    return !!label && (label===query || label.includes(query))
  })
}
