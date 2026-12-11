import type {ConversationActivity} from '../../../shared/activity'
import type {GroupMemberEvidence,MemberState} from '../../../shared/groupStatus'
import type {SessionSummary} from '../../../shared/types'
import {api,select,toast} from '../store'
import {useI18n} from '../i18n'

export interface GroupStatusRow {member:SessionSummary;evidence?:GroupMemberEvidence;state:MemberState;activity:ConversationActivity}
export function GroupStatusTable({rows,onClose}:{rows:GroupStatusRow[];onClose:()=>void}) {
  const {t}=useI18n()
  const labels={merged:t('Fusionnée','Merged'),closed:t('Fermée','Closed'),open:t('Ouverte','Open'),draft:t('Brouillon','Draft')}
  const hasPr=rows.some(row=>row.evidence?.pr || row.evidence?.pullRequests?.length)
  return <div className="group-status-table-scroll" role="region" aria-label={t('Avancement des conversations','Conversation progress')} tabIndex={0}>
    <table className="group-status-table">
      <thead><tr><th scope="col">{t('Conversation','Conversation')}</th><th scope="col">{t('Avancement','Progress')}</th>{hasPr && <th scope="col">PR</th>}</tr></thead>
      <tbody className="group-status-list">{rows.map(({member,state,evidence})=>{
        const prs=evidence?.pullRequests?.length?evidence.pullRequests:evidence?.pr?[evidence.pr]:[]
        const plan=evidence?.plan,step=plan?.find(item=>item.status==='in_progress')
        return <tr key={member.id} className="group-status-member" data-tone={state.tone}>
          <th scope="row"><button type="button" className="group-status-title" onClick={()=>{onClose();void select(member.id)}}>{member.title}</button></th>
          <td><span className="group-status-label">{t(...state.label)}</span>
            {step && <small>{step.label}</small>}
            {!step && evidence?.latestReply && <small className="group-status-excerpt" title={evidence.latestReply}>{evidence.latestReply}</small>}
            {plan?.length ? <small>{plan.filter(item=>item.status==='completed').length}/{plan.length} {t('étapes du plan','plan steps')}</small> : null}
            {evidence?.ship && <small>{t('Revue','Review')} · {t('tour','round')} {evidence.ship.round}{evidence.ship.grade ? ' · '+evidence.ship.grade : ''}</small>}
          </td>
          {hasPr && <td>{prs.length?prs.map(pr=><button key={pr.url} type="button" className="group-status-pr" data-state={pr.state}
            aria-label={pr.url} title={pr.url} onClick={()=>void api.openExternal(pr.url).catch(error=>toast(error.message))}>
            #{pr.number} · {pr.state?labels[pr.state]:t('À vérifier','Unverified')}{pr.state==='merged' && pr.base?' · '+pr.base:''}
          </button>):<span className="muted">{t('Aucune PR liée','No linked PR')}</span>}</td>}
        </tr>
      })}</tbody>
    </table>
  </div>
}
