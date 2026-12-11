import type {ReactNode} from 'react'
import {conversationLinkId,conversationReferences} from '../../../shared/conversationLinks'
import {openConversationLink,toast} from '../store'
import {useI18n} from '../i18n'

export function ConversationLink({url,children}:{url:string;children:ReactNode}) {
  const {t}=useI18n(),id=conversationLinkId(url)
  if(!id)return <>{children}</>
  return <a className="conversation-link" href={url} data-conversation-id={id} title={t('Ouvrir cette conversation dans Apex','Open this conversation in Apex')} onClick={event=>{
    event.preventDefault()
    void openConversationLink(url).catch(error=>toast(error instanceof Error?error.message:String(error)))
  }}>{children}</a>
}
export function ConversationText({text}:{text:string}) {
  const refs=conversationReferences(text)
  if(!refs.length)return <>{text}</>
  const out:ReactNode[]=[];let position=0
  for(const ref of refs){out.push(text.slice(position,ref.start),<ConversationLink key={ref.start} url={ref.url}>{ref.url}</ConversationLink>);position=ref.end}
  out.push(text.slice(position));return <>{out}</>
}
