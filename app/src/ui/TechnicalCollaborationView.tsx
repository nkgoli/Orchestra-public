/** Present projected technical exchanges and their measurement window without treating peer replies as work authority. */

import type { TechnicalCollaborationView as Projection } from "../core/technical-collaboration.js";

/** Show service-provided exchange counts, states and question/answer details with an explicit empty view. */
export function TechnicalCollaborationView({ projection }: { readonly projection?: Projection }) {
  return <section className="memory-inspector__collection technical-collaboration" aria-labelledby="technical-collaboration-title">
    <header className="memory-inspector__collection-header">
      <div><p>Between subagents</p><h2 id="technical-collaboration-title">Questions about shared details</h2></div>
      <span>{projection?.exchangeCountLabel ?? "0 exchanges"}</span>
    </header>
    {!projection?.items.length ? <p className="memory-inspector__empty">
      No questions between subagents yet. When the Agent lets subagents check a shared detail with each other,
      their questions and answers appear here.
    </p> : <>
      <dl className="technical-collaboration__metrics" aria-label="Collaboration metrics">
        <div><dt>Waiting</dt><dd>{projection.pending}</dd></div>
        <div><dt>Answered</dt><dd>{projection.answered}</dd></div>
        <div><dt>Acknowledged</dt><dd>{projection.acknowledged}</dd></div>
        <div><dt>Escalated</dt><dd>{projection.escalated}</dd></div>
        <div><dt>Median reply</dt><dd>{projection.medianReplyLabel}</dd></div>
      </dl>
      <p className="technical-collaboration__notice">{projection.measurementNotice} {projection.windowNotice}</p>
      <div className="technical-collaboration__threads">
        {projection.items.map((item) => <details key={item.id} className="technical-collaboration__thread">
          <summary><span>{item.question}</span><strong>{item.statusLabel}</strong></summary>
          <div className="technical-collaboration__body">
            <p><strong>{item.fromLabel}</strong> → <strong>{item.toLabel}</strong></p>
            <p className="technical-collaboration__notice">{item.taskPairLabel} · {item.sessionId}</p>
            <h3>Question</h3><p>{item.question}</p>
            {item.answer !== undefined && <><h3>Answer</h3><p>{item.answer}</p></>}
            {item.escalationReasonLabel && <p>Lead decision required: {item.escalationReasonLabel}</p>}
            <p className="technical-collaboration__notice">Informational exchange only. Requirements, ownership and recovery remain with the Agent.</p>
          </div>
        </details>)}
      </div>
    </>}
  </section>;
}
