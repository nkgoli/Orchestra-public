/** Present only currently projected main-chat questions and decisions, with their exact service fences. */
import { useState } from "react";
import type { AgentQuestionProjection, RemoteChatProjection, RemoteChatTakeover,
  WorkPlanBrowserCheck, WorkPlanProposal, WorkPlanReview, WorkPlanReviewDesign, WorkPlanYourTask } from "@orchestra/schemas/wire/remote-chat";
import { ConversationMarkdown } from "../ui/ConversationMarkdown.js";
import { formatCompact, formatCost } from "../ui/usage-format.js";

type Action =
  | { kind: "question"; id: string; value: AgentQuestionProjection }
  | { kind: "stage"; id: string; value: WorkPlanReview }
  | { kind: "proposal"; id: string; value: WorkPlanProposal }
  | { kind: "takeover"; id: string; value: RemoteChatTakeover }
  | { kind: "completeTask"; id: string; value: WorkPlanYourTask };
type Run = (operation: "question" | "decision", payload: Record<string, unknown>) => Promise<boolean>;
const BROWSER_OUTCOMES = { passed: "Passed", failed: "Failed", inconclusive: "Inconclusive", notRun: "Not run" } as const;

/** ADR-352/PM-107: what the phase spent and the forecast for the next, in words; the desktop card also shows the forecast's basis. */
function spendLines(spend: NonNullable<WorkPlanReview["spend"]>): readonly string[] {
  const { phase, next } = spend;
  const lines = [phase.requestCount === 0 ? "Nothing measured for this phase yet."
    : `This phase spent ${phase.costUsd === null ? `${formatCompact(phase.totalTokens)} tokens; its cost was not reported` : formatCost(phase.costUsd)}.`];
  if (next?.status === "forecast" && next.tokens !== undefined) {
    const { tokens, costUsd } = next;
    const amount = costUsd === undefined ? `${formatCompact(tokens.expected)} tokens` : formatCost(costUsd.expected);
    const range = costUsd !== undefined ? (costUsd.low === undefined || costUsd.high === undefined ? "" : ` (${formatCost(costUsd.low)}–${formatCost(costUsd.high)})`)
      : tokens.low === undefined || tokens.high === undefined ? "" : ` (${formatCompact(tokens.low)}–${formatCompact(tokens.high)})`;
    lines.push(`Forecast for the next phase: about ${amount}${range} for ${next.plannedTasks} planned ${next.plannedTasks === 1 ? "task" : "tasks"}` +
      `${next.confidence === undefined ? "" : `, ${next.confidence} confidence`}.`);
  } else if (next !== undefined) {
    lines.push(next.status === "noPlannedTasks" ? "No forecast for the next phase: it has no planned tasks yet." : "No forecast for the next phase yet.");
  }
  return lines;
}

/** ADR-360 step 4: a design the phase built from, in words; Design mode on the computer draws its screens. */
function designLine({ title, revision, screens, latestRevision, removed }: WorkPlanReviewDesign): string {
  const since = removed === true ? " It was removed since." : latestRevision === undefined ? "" : ` Revision ${latestRevision} was saved since.`;
  return `${title}, revision ${revision}: ${screens.map((screen) => screen.title).join(", ")}.${since}`;
}

/** ADR-350: one flow a subagent tried in the browser, in its words; ADR-360 step 5: with the design screen it compared with. */
function browserCheckLine({ outcome, name, task, design }: WorkPlanBrowserCheck): string {
  const compared = design === undefined ? ""
    : `, compared with ${design.screen === undefined ? design.title : `${design.screen.title} in ${design.title}`}, revision ${design.revision}`;
  return `${BROWSER_OUTCOMES[outcome]}: ${name} (${task})${compared}`;
}

/** Keep one action at a time near the composer; changing cards never changes authoritative state. */
export function RemoteDecisions({ projection, disabled, run }: {
  readonly projection: RemoteChatProjection;
  readonly disabled: boolean;
  readonly run: Run;
}) {
  const plan = projection.planDecisionContext;
  const actions: Action[] = [
    ...(projection.agentQuestions ?? []).map((value) => ({ kind: "question" as const, id: value.questionId, value })),
    // ADR-359: each phase waiting for review has its own card.
    ...(plan?.reviews ?? (plan?.review === undefined ? [] : [plan.review]))
      .filter(value => !projection.humanWaitDefaults?.some(wait => wait.kind === "review" && wait.id === value.approvalId && wait.immediate === true))
      .map((value) => ({ kind: "stage" as const, id: value.approvalId, value })),
    ...(plan?.proposal === undefined ? [] : [{ kind: "proposal" as const, id: plan.proposal.proposalId, value: plan.proposal }]),
    ...(projection.takeovers ?? []).map((value) => ({ kind: "takeover" as const, id: value.id, value })),
    ...(plan?.yourTasks ?? []).map((value) => ({ kind: "completeTask" as const, id: value.taskId, value })),
  ];
  const [selected, setSelected] = useState<string>();
  const index = Math.max(0, actions.findIndex((action) => `${action.kind}:${action.id}` === selected));
  const action = actions[index];
  if (action === undefined) return null;
  const key = `${action.kind}:${action.id}`;
  const defaultKind = action.kind === "stage" ? "review" : action.kind === "completeTask" ? "task" : action.kind;
  const waitDefault = projection.humanWaitDefaults?.find((entry) => entry.kind === defaultKind && entry.id === action.id);
  return <section className="remote-chat__decisions" aria-label="Agent questions and decisions">
    <header><strong>{action.kind === "question" ? "Agent question" : "Your response"}</strong></header>
    {actions.length > 1 && <label htmlFor="remote-pending-response">Pending responses
      <select id="remote-pending-response" value={key} onChange={(event) => setSelected(event.target.value)}>
        {actions.map((entry) => <option key={`${entry.kind}:${entry.id}`} value={`${entry.kind}:${entry.id}`}>{actionLabel(entry)}</option>)}
      </select>
    </label>}
    {/* Keep drafts mounted by action identity while polling or navigating pending responses. */}
    {actions.map((entry) => <div key={`${entry.kind}:${entry.id}`} hidden={`${entry.kind}:${entry.id}` !== key}>
      <DecisionCard action={entry} version={plan?.version} disabled={disabled} run={run} />
    </div>)}
    {waitDefault && <small>Standing default at {waitDefault.decidesAt}. Review it on your computer.</small>}
  </section>;
}

function actionLabel(action: Action): string {
  const kind = action.kind === "question" ? "Question" : action.kind === "stage" ? "Phase review"
    : action.kind === "proposal" ? "Plan change" : action.kind === "takeover" ? "Takeover" : "Your Task";
  const summary = action.kind === "question" ? action.value.question
    : action.kind === "takeover" || action.kind === "completeTask" ? action.value.title : action.value.summary;
  return `${kind} · ${summary.slice(0, 80)}`;
}

function DecisionCard({ action, version, disabled, run }: {
  readonly action: Action; readonly version?: number; readonly disabled: boolean; readonly run: Run;
}) {
  const [note, setNote] = useState("");
  const [choice, setChoice] = useState("");
  const label = `remote-decision-${action.kind}-${action.id}`;
  const choices = action.kind === "question" ? action.value.choices : action.kind === "completeTask" ? action.value.choices : undefined;
  const decide = (decision: string) => {
    if (disabled) return;
    switch (action.kind) {
      case "stage":
        void run("decision", { kind: "stage", expectedVersion: version, stageId: action.value.stageId,
          approvalId: action.value.approvalId, decision, ...(decision === "anotherRound" ? { feedback: note } : {}) }); break;
      case "proposal":
        void run("decision", { kind: "proposal", expectedVersion: version, proposalId: action.value.proposalId, decision,
          ...(note.trim() ? { reason: note } : {}) }); break;
      case "takeover":
        void run("decision", { kind: "takeover", expectedVersion: action.value.version, taskId: action.value.id, decision }); break;
      case "completeTask":
        void run("decision", { kind: "completeTask", expectedVersion: version, taskId: action.value.taskId,
          ...(choice ? { choice } : {}), ...(note.trim() ? { note } : {}) }); break;
      case "question":
        void run("question", { questionId: action.value.questionId, answer: decision === "skip" ? { kind: "skip" }
          : choice ? { kind: "choice", choice, ...(note.trim() ? { note } : {}) } : { kind: "text", text: note } }); break;
    }
  };
  const summary = action.kind === "question" ? action.value.question
    : action.kind === "takeover" ? `${action.value.title}\n\n${action.value.takeover.reason}`
    : action.kind === "completeTask" ? `${action.value.title}\n\n${action.value.doneWhen}` : action.value.summary;
  return <div className="remote-chat__decision-card">
    <ConversationMarkdown source={summary} />
    {action.kind === "stage" && action.value.spend !== undefined && spendLines(action.value.spend).map((line) => <p key={line} className="remote-chat__spend">{line}</p>)}
    {action.kind === "stage" && <details><summary>Review criteria and artifacts</summary>
      <ul>{action.value.criteria.map((criterion, index) => <li key={index}>{criterion.met ? "Met" : "Unmet"}: {criterion.criterion} {criterion.note}</li>)}</ul>
      {/* ADR-360 step 4: the designs the phase built from, by name; their screens are drawn on the computer. */}
      {(action.value.designs?.length ?? 0) > 0 && <><p>Designed, as the phase cites it:</p>
        <ul>{action.value.designs!.map((design) => <li key={design.name}>{designLine(design)}</li>)}</ul></>}
      {/* ADR-350: what the phase's Tasks tried in the browser, as the subagents report it; screenshots stay on the computer. */}
      {(action.value.browserChecks?.length ?? 0) > 0 && <><p>Tested in the browser, as the subagents report:</p>
        <ul>{action.value.browserChecks!.map((check, index) => <li key={index}>{browserCheckLine(check)}</li>)}</ul></>}
      {action.value.artifacts.map((artifact) => <p key={artifact}>{artifact}</p>)}
      {(action.value.previews?.length ?? 0) > 0 && <small>Open the preview on your computer before approving if needed.</small>}
    </details>}
    {choices !== undefined && <label htmlFor={`${label}-choice`}>Choice<select id={`${label}-choice`} value={choice} disabled={disabled}
      onChange={(event) => setChoice(event.target.value)}><option value="">Choose or write an answer</option>
      {choices.map((value) => <option key={value} value={value}>{value}</option>)}</select></label>}
    {action.kind !== "takeover" && <label htmlFor={label}>{action.kind === "question" ? "Your answer or note" : "Note"}
      <textarea id={label} value={note} maxLength={2000} rows={2} disabled={disabled} onChange={(event) => setNote(event.target.value)} /></label>}
    <div className="remote-chat__actions">
      {action.kind === "question" ? <><button type="button" disabled={disabled || (!choice && !note.trim())} onClick={() => decide("answer")}>Answer</button>
        <button type="button" disabled={disabled} onClick={() => decide("skip")}>Skip</button></>
        : action.kind === "stage" ? <><button type="button" disabled={disabled} onClick={() => decide("approve")}>Approve phase</button>
          <button type="button" disabled={disabled || !note.trim()} onClick={() => decide("anotherRound")}>Request another round</button></>
        : action.kind === "proposal" ? <><button type="button" disabled={disabled} onClick={() => decide("accept")}>Accept change</button>
          <button type="button" disabled={disabled} onClick={() => decide("decline")}>Decline</button></>
        : action.kind === "takeover" ? <><button type="button" disabled={disabled} onClick={() => decide("allow")}>Allow takeover</button>
          <button type="button" disabled={disabled} onClick={() => decide("decline")}>Decline</button></>
        : <button type="button" disabled={disabled || (choices !== undefined && !choice)} onClick={() => decide("complete")}>Submit completion</button>}
    </div>
  </div>;
}
