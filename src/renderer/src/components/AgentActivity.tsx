import './agent-activity.css'

/** A work signal, separate from generic loading. Only mount it for reported engine/background activity. */
export function AgentActivity({label,small=false}:{label?:string;small?:boolean}) {
  return <span className={`agent-activity${small?' small':''}`} role={label?'img':undefined} aria-label={label} aria-hidden={label?undefined:true} title={label}>
    <span className="agent-activity-orbit"/>
  </span>
}
