/**
 * Keep requests awaiting human input in a single, collapsible flyout above the composer. Show one request at
 * a time, with paging when several are pending.
 */

import type { DecisionTarget } from "./decision-navigation.js";
import { useContext, useEffect, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { OpenAssetReview } from "./CanvasModePanes.js";
import { phaseName, planAttention, type ProjectPlanDecision, type WorkPlanProjection } from "../core/project-plan.js";
import type { TaskTakeoverDecision } from "../core/task-takeover.js";
import type { ProjectResetRequest } from "../core/project-reset.js";
import type { AgentQuestion, AgentQuestionAnswer, AgentQuestionReply, HumanWaitDefault } from "../core/agent-question.js";
import type { WorkHierarchyItem } from "../core/work-hierarchy.js";
import { findTeamAgent, teamAgentLabel } from "../core/subagent.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { CopyTextButton } from "./CopyTextButton.js";
import { ReviewBrowserChecks, type LoadScreenshot } from "./ReviewBrowserChecks.js";
import { ReviewDesigns } from "./ReviewDesigns.js";
import type { LoadDesign } from "./use-design-loader.js";
import { PhaseReviewResults } from "./PhaseReviewResults.js";
import { ReviewSpend } from "./ReviewSpend.js";
import { ProviderSignInButton } from "./ProviderSignIn.js";
import { recoveryHeading, usageLimitNote } from "./task-execution.js";
import "./chat-action-flyout.css";

type Review = NonNullable<WorkPlanProjection["review"]>;
type Proposal = NonNullable<WorkPlanProjection["proposal"]>;
type YourTask = NonNullable<WorkPlanProjection["yourTasks"]>[number];

/** One thing that waits on the human, in the order they are asked. */
type FlyoutAction =
  | { readonly key: string; readonly kind: "assets"; readonly title: string; readonly detail: string }
  | { readonly key: string; readonly kind: "review"; readonly review: Review }
  | { readonly key: string; readonly kind: "proposal"; readonly proposal: Proposal }
  | { readonly key: string; readonly kind: "question"; readonly question: AgentQuestion }
  | { readonly key: string; readonly kind: "takeover"; readonly item: WorkHierarchyItem }
  | { readonly key: string; readonly kind: "recovery"; readonly item: WorkHierarchyItem }
  | { readonly key: string; readonly kind: "task"; readonly task: YourTask };

/** ADR-337: what happens when the human does not answer in time, by kind of request. ADR-374: a used-up recovery has no default. */
const DEFAULT_LINE: Readonly<Record<Exclude<FlyoutAction["kind"], "assets">, string>> = {
  review: "Approves automatically at",
  proposal: "Accepted by default at",
  question: "The Agent goes on without an answer at",
  takeover: "Project settings allow this takeover at",
  recovery: "Decided by default at",
  task: "The Agent goes on without it at",
};

/** The id a request's default names: its approval, proposal, question, Task or planned task. */
function defaultId(action: FlyoutAction): string | undefined {
  switch (action.kind) {
    case "assets": return action.key;
    case "review": return action.review.approvalId;
    case "proposal": return action.proposal.proposalId;
    case "question": return action.question.questionId;
    case "takeover": return action.item.id;
    case "recovery": return action.item.id;
    case "task": return action.task.taskId;
  }
}

const EYEBROW: Readonly<Record<FlyoutAction["kind"] | "choice", string>> = {
  assets: "Asset review",
  review: "Phase review",
  proposal: "Plan change",
  question: "Question",
  takeover: "Takeover",
  recovery: "Recovery",
  task: "Your task",
  choice: "Your choice",
};

/**
 * The actions waiting on the human: the phase reviews first (ADR-359: several phases may wait at once), then a plan change, the
 * Agent's questions as it asked them, takeovers and the human's tasks in plan order.
 */
export function chatFlyoutActions(plan: WorkPlanProjection | undefined, workItems: readonly WorkHierarchyItem[] | undefined,
  questions?: readonly AgentQuestion[] | undefined, defaults?: readonly HumanWaitDefault[]): readonly FlyoutAction[] {
  const actions: FlyoutAction[] = [
    ...planAttention(plan, defaults).reviews.map((review) => ({ key: JSON.stringify(["review", review.stageId, review.approvalId]), kind: "review" as const, review })),
    ...(plan?.proposal === undefined ? [] : [{ key: `proposal:${plan.proposal.proposalId}`, kind: "proposal" as const, proposal: plan.proposal }]),
    ...(questions ?? []).map((question) => ({ key: question.questionId, kind: "question" as const, question })),
    ...(workItems ?? []).filter((item) => item.takeover !== undefined && !item.signInRequired)
      .map((item) => ({ key: `takeover:${item.id}`, kind: "takeover" as const, item })),
    // ADR-374: a stalled Task whose every recovery step is used up waits for the human's choice.
    ...(workItems ?? []).filter((item) => item.signInRequired || (item.recovery === "needsYou" && item.takeover === undefined))
      .map((item) => ({ key: `recovery:${item.id}`, kind: "recovery" as const, item })),
    ...(plan?.yourTasks ?? []).map((task) => ({ key: `task:${task.taskId}`, kind: "task" as const, task })),
  ];
  // This is an invitation to inspect saved drafts. Only the library can approve specific versions.
  const count = plan?.assetApprovalCount;
  if (!actions.length && count && count > 0) {
    actions.push({ key: "assets", kind: "assets", title: "Asset approval needed",
      detail: `Your plan requires approved assets. ${count === 1 ? "1 draft is" : count + " drafts are"} ready for review.` });
  }
  return actions;
}

/** One explicit decision for the displayed Task in Chat, Work or One shot.
 * Task token grants belong to the existing Token usage panel. A provider
 * retry restarts with the same profile and never bypasses a provider reset. */
export function UsageLimitActions({ item, owner, disabled, onOpenTask, onReset, onTakeoverDecision }: {
  readonly item: WorkHierarchyItem;
  readonly owner?: string | undefined;
  readonly disabled: boolean;
  readonly onOpenTask?: ((item: WorkHierarchyItem) => void) | undefined;
  readonly onReset?: ((request: ProjectResetRequest) => Promise<boolean>) | undefined;
  readonly onTakeoverDecision?: ((decision: TaskTakeoverDecision) => Promise<boolean>) | undefined;
}) {
  const [state, setState] = useState<"ready" | "sending" | "sent" | "failed">("ready");
  if (!item.signInRequired && item.usageLimit === "task") return onOpenTask
    ? <button type="button" onClick={() => onOpenTask(item)}>Review token usage</button> : null;
  const expectedAgentId = item.assignedTo?.kind === "agent" ? item.assignedTo.id : undefined;
  const locked = disabled || state === "sending" || state === "sent";
  const submit = async (send: () => Promise<boolean>) => {
    if (locked) return;
    setState("sending");
    try { setState(await send() ? "sent" : "failed"); }
    catch { setState("failed"); }
  };
  return <>
    {state === "failed" && <span role="alert">{item.signInRequired
      ? "Couldn’t confirm the resume. Check the Task and provider sign-in before trying again."
      : "Couldn’t confirm your choice. Check the Task before trying again."}</span>}
    {state === "sent" && <span role="status">Choice sent</span>}
    {item.signInRequired && <ProviderSignInButton agentId={expectedAgentId} />}
    {!item.signInRequired && item.agentTakeover && onTakeoverDecision &&
      <button type="button" disabled={locked} onClick={() => void submit(() =>
        onTakeoverDecision({ taskId: item.id, expectedVersion: item.version, decision: "agent" }))}>Let the Agent take over</button>}
    {onReset && expectedAgentId && <button type="button" disabled={locked}
      onClick={() => void submit(() => onReset({ taskIds: [item.id], providerRetry: {
        expectedVersion: item.version, expectedAgentId,
      } }))}>{item.signInRequired ? "Resume after sign-in" : "Retry with " + (owner ?? "the same profile")}</button>}
  </>;
}

/** Show a single request with only the actions available in this view. */
export function ChatActionFlyout({ onOpenTask, focusRequest, plan, workItems, questions, defaults, agents, agentId, onPlanDecision, onTakeoverDecision, onReset, onQuestionAnswer, onOpenPlan,
  onOpenPreview, onLoadScreenshot, onLoadDesign, onOpenDesign, welcome, paused = false, decisionsDisabled = false }: {
  readonly focusRequest?: DecisionTarget | undefined;
  readonly onOpenTask?: ((item: WorkHierarchyItem) => void) | undefined;
  readonly plan?: WorkPlanProjection | undefined;
  /** The project's Tasks; one waiting on a takeover answer is asked here. */
  readonly workItems?: readonly WorkHierarchyItem[] | undefined;
  /** ADR-323: the Agent's questions the human has not answered. */
  readonly questions?: readonly AgentQuestion[] | undefined;
  /** ADR-337: when each waiting request goes ahead by default. */
  readonly defaults?: readonly HumanWaitDefault[] | undefined;
  /** The team, for display names. */
  readonly agents: readonly { readonly id: string; readonly name: string }[];
  /** ADR-356: the Agent's own profile, which a takeover card can hand the Task to instead. */
  readonly agentId?: string | undefined;
  readonly onPlanDecision?: ((decision: ProjectPlanDecision) => Promise<boolean>) | undefined;
  readonly onTakeoverDecision?: ((decision: TaskTakeoverDecision) => Promise<boolean>) | undefined;
  /** ADR-373/374: restarts a Task as a fresh copy for a new subagent, where its recovery is used up. */
  readonly onReset?: ((request: ProjectResetRequest) => Promise<boolean>) | undefined;
  readonly onQuestionAnswer?: ((reply: AgentQuestionReply) => Promise<boolean>) | undefined;
  /** Opens the planning board; absent while Plan mode already shows it. */
  readonly onOpenPlan?: (() => void) | undefined;
  /** Plays the project's Preview beside a phase review (ADR-311 step 4). */
  readonly onOpenPreview?: (() => void) | undefined;
  /** ADR-350: loads a screenshot kept from a subagent's browser test. */
  readonly onLoadScreenshot?: LoadScreenshot | undefined;
  /** ADR-360 step 4: reads a design at the revision a review shows, and opens one in Design mode. */
  readonly onLoadDesign?: LoadDesign | undefined;
  readonly onOpenDesign?: ((name: string, screenId?: string) => void) | undefined;
  /** A new project's starters, shown when nothing waits on the human. */
  readonly welcome?: ReactNode;
  /** The project is paused: an answer is kept and reaches the Agent when the human resumes the project. */
  readonly paused?: boolean;
  /** The last validated view is stale; refresh before deciding work shown here. */
  readonly decisionsDisabled?: boolean;
}) {
  const openAssets = useContext(OpenAssetReview);
  const all = chatFlyoutActions(plan, workItems, questions, defaults);
  const actions = focusRequest ? all.filter(item => item.kind === focusRequest.kind && defaultId(item) === focusRequest.id) : all;
  const [shown, setShown] = useState<{ readonly key: string; readonly position: number } | undefined>();
  const [collapsed, setCollapsed] = useState(false);
  const [pending, setPending] = useState(false);
  const [notes, setNotes] = useState<Readonly<Record<string, string>>>({});
  // Reviews can disappear while the human types. A draft never follows the pager's position.
  const [drafts, setDrafts] = useState<ReadonlyMap<string, { phase: string; text: string }>>(() => new Map());
  const feedbackFormId = useId();
  useEffect(() => {
    if (focusRequest) setCollapsed(false);
  }, [focusRequest]);
  if (focusRequest?.kind === "permission") return null;
  const discard = (key: string) => setDrafts(previous => {
    const next = new Map(previous);
    next.delete(key);
    return next;
  });
  // An expired or remotely answered review has no send target. Leave a read-only copy until dismissed.
  const retired = [...drafts].filter(([key, draft]) => draft.text.trim() && !all.some(item => item.key === key));
  const unsent = retired.map(([key, draft]) => <details key={key}>
    <summary>Unsent feedback for {draft.phase} · review no longer open</summary>
    <p className="action-flyout__caption">{draft.text}</p>
    <div className="action-flyout__actions">
      <CopyTextButton text={draft.text} />
      <button type="button" onClick={() => discard(key)}>Discard feedback</button>
    </div>
  </details>);
  if (actions.length === 0) {
    if (unsent.length) return <section className="action-flyout" aria-label="Unsent feedback">
      <div className="action-flyout__body">{unsent}</div>
    </section>;
    if (focusRequest) return <section className="action-flyout" role="status">
      {decisionsDisabled ? "Checking for this request…" : "This request is no longer waiting for you."}
    </section>;
    return welcome === undefined ? null : <section className="action-flyout action-flyout--welcome" aria-label="Get started">{welcome}</section>;
  }
  // The action shown stays put while others come and go, even one asked ahead of it; an answered
  // one gives way to the next in its place.
  const found = actions.findIndex(({ key }) => key === shown?.key);
  const index = found >= 0 ? found : Math.min(shown?.position ?? 0, actions.length - 1);
  const action = actions[index]!;
  const feedback = drafts.get(action.key)?.text;
  const setFeedback = (text: string | undefined): void => {
    if (text === undefined) return discard(action.key);
    if (action.kind !== "review" || !plan) return;
    const phase = phaseName(plan, action.review.stageId);
    setDrafts(previous => new Map(previous).set(action.key, { phase, text }));
  };
  if (shown?.key !== action.key || shown.position !== index) setShown({ key: action.key, position: index });
  const show = (next: number): void => {
    const position = (next + actions.length) % actions.length;
    setShown({ key: actions[position]!.key, position });
  };

  /** Send one typed decision; a refused one leaves the flyout as it was. */
  const send = async (run: () => Promise<boolean> | undefined): Promise<boolean> => {
    if (decisionsDisabled) return false;
    setPending(true);
    try { return (await run()) === true; }
    finally { setPending(false); }
  };
  const decidePlan = (decision: ProjectPlanDecision) => send(() => onPlanDecision?.(decision));
  // ADR-337: a paused project decides nothing by default, so its requests show no time.
  const usage = (action.kind === "recovery" || action.kind === "takeover") && (action.item.signInRequired || action.item.usageLimit) ? action.item : undefined;
  const decidesAt = paused || usage ? undefined : defaults?.find(({ kind, id }) => kind === action.kind && id === defaultId(action))?.decidesAt;
  const defaultLine = action.kind === "assets" || decidesAt === undefined ? null : (
    <p className="action-flyout__caption action-flyout__default">
      {DEFAULT_LINE[action.kind]} {new Date(decidesAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.
    </p>
  );
  const complete = async (task: YourTask, choice?: string): Promise<void> => {
    if (plan === undefined) return;
    const note = notes[task.taskId]?.trim() ?? "";
    if (await decidePlan({ kind: "edit", expectedVersion: plan.version,
      ops: [{ op: "completeTask", taskId: task.taskId, ...(choice === undefined ? {} : { choice }), ...(note === "" ? {} : { note }) }] })) {
      setNotes(({ [task.taskId]: _answered, ...rest }) => rest);
    }
  };
  /** Answers the Agent's question; its note or written answer is kept until the answer is sent. */
  const answerQuestion = async (question: AgentQuestion, answer: AgentQuestionAnswer): Promise<void> => {
    if (await send(() => onQuestionAnswer?.({ questionId: question.questionId, answer }))) {
      setNotes(({ [question.questionId]: _answered, ...rest }) => rest);
    }
  };
  /** A picked choice carries the note written beside it. */
  const pickChoice = (question: AgentQuestion, choice: string): Promise<void> => {
    const note = notes[question.questionId]?.trim() ?? "";
    return answerQuestion(question, { kind: "choice", choice, ...(note === "" ? {} : { note }) });
  };
  const eyebrow = usage ? recoveryHeading(usage) : EYEBROW[action.kind === "task" && action.task.choices !== undefined ? "choice" : action.kind];
  const title = action.kind === "review" ? `${plan === undefined ? action.review.stageId : phaseName(plan, action.review.stageId)} is ready for your review`
    : action.kind === "proposal" ? "The Agent proposes a change"
      : action.kind === "question" ? action.question.question
        // ADR-358: only the Agent's own rescue still asks; an earlier request may name a subagent profile.
        : action.kind === "takeover" ? (action.item.takeover!.profileId === agentId ? `Let the Agent take over “${action.item.title}”?`
          : `Let a fresh ${teamAgentLabel(agents, action.item.takeover!.profileId) ?? action.item.takeover!.profileId} take over “${action.item.title}”?`)
          : action.kind === "recovery" ? (usage?.signInRequired ? `Sign in to continue “${usage.title}”` : usage ? `How should “${usage.title}” continue?` : `“${action.item.title}” keeps failing`)
            : action.kind === "assets" ? action.title : action.task.title;
  const openPlan = onOpenPlan === undefined ? null
    : <button type="button" className="action-flyout__link" onClick={onOpenPlan}>Open the plan</button>;
  /** Number keys pick a choice, and Escape minimizes the flyout, as in Codex and Claude. */
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === "Escape" && !collapsed) { event.preventDefault(); setCollapsed(true); return; }
    if (collapsed || event.defaultPrevented || event.repeat || event.nativeEvent.isComposing ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const choices = action.kind === "task" ? action.task.choices : action.kind === "question" ? action.question.choices : undefined;
    if (choices === undefined || pending || decisionsDisabled || event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
    const choice = /^[1-9]$/u.test(event.key) ? choices[Number(event.key) - 1] : undefined;
    if (choice === undefined) return;
    event.preventDefault();
    if (action.kind === "task") void complete(action.task, choice);
    else if (action.kind === "question") void pickChoice(action.question, choice);
  };

  return (
    <section className="action-flyout" aria-label="Waiting on you" data-kind={action.kind} data-collapsed={collapsed ? "true" : "false"} onKeyDown={onKeyDown}>
      <header className="action-flyout__bar">
        <span className="action-flyout__eyebrow">{eyebrow}</span>
        {collapsed && <span className="action-flyout__peek">{title}</span>}
        {actions.length > 1 && (
          <span className="action-flyout__pager">
            <button type="button" aria-label="Previous" onClick={() => show(index - 1)}><FactoryIcon name="arrowLeft" size={13} /></button>
            <span aria-live="polite">{index + 1} of {actions.length}</span>
            <button type="button" aria-label="Next" onClick={() => show(index + 1)}><FactoryIcon name="arrowRight" size={13} /></button>
          </span>
        )}
        <button type="button" className="action-flyout__toggle" aria-expanded={!collapsed}
          aria-label={collapsed ? "Show what waits on you" : "Minimize"} onClick={() => setCollapsed(!collapsed)}>
          <FactoryIcon name="chevronDown" size={14} />
        </button>
      </header>
      {/* P10UXFIX-01: the text scrolls, and what decides the request stays in view under it, above the message box. */}
      {!collapsed && (
        <div className="action-flyout__body" aria-label={title}>
          {unsent}
          <h2>{title}</h2>
          {action.kind === "assets" && <p>{action.detail}{!openAssets && " Open Assets in the desktop app to review them."}</p>}
          {action.kind === "review" && <>
            <PhaseReviewResults key={action.review.approvalId} review={action.review} plan={plan}
              onOpenPreview={onOpenPreview} onOpenDesign={onOpenDesign} />
            <p>{action.review.summary}</p>
            {action.review.criteria.length > 0 && (
              <ul className="action-flyout__criteria" aria-label="The Agent's check of what finishes this phase">
                {action.review.criteria.map((criterion) => (
                  <li key={criterion.criterion} data-met={criterion.met ? "true" : "false"}>
                    <span>{criterion.met ? "Met" : "Not met"}</span> {criterion.criterion}{criterion.note === "" ? "" : ` — ${criterion.note}`}
                  </li>
                ))}
              </ul>
            )}
            {action.review.designs !== undefined && (
              <ReviewDesigns designs={action.review.designs} onLoadDesign={onLoadDesign} onOpenDesign={onOpenDesign} />
            )}
            {action.review.browserChecks !== undefined && (
              <ReviewBrowserChecks checks={action.review.browserChecks} onLoadScreenshot={onLoadScreenshot} onLoadDesign={onLoadDesign}
                onOpenDesign={onOpenDesign} />
            )}
            {/* ADR-352: what the phase spent, and what the phase approving starts may cost, right above the decision. */}
            {action.review.spend !== undefined && (
              <ReviewSpend spend={action.review.spend} phaseName={(stageId) => plan === undefined ? stageId : phaseName(plan, stageId)} />
            )}
            {feedback !== undefined && (
              <form id={feedbackFormId} className="action-flyout__feedback" onSubmit={(event) => {
                event.preventDefault();
                if (pending || feedback.trim() === "" || plan === undefined) return;
                void decidePlan({ kind: "stage", expectedVersion: plan.version, stageId: action.review.stageId, approvalId: action.review.approvalId,
                  decision: "anotherRound", feedback: feedback.trim() }).then((sent) => { if (sent) setFeedback(undefined); });
              }}>
                <label>What should change?
                  <textarea key={action.key} disabled={pending} value={feedback} maxLength={2000} rows={3} autoFocus onChange={(event) => setFeedback(event.target.value)} />
                </label>
              </form>
            )}
          </>}
          {action.kind === "proposal" && <p>{action.proposal.summary}</p>}
          {action.kind === "takeover" && <>
            <p>{action.item.takeover!.reason}</p>
            {!paused && !decidesAt && <p>Waiting for your approval. The Task stays with its current owner until you decide.</p>}
            <p className="action-flyout__caption">
              The new one picks up from {((name) => name === undefined ? "the" : `${name}'s`)(findTeamAgent(agents, action.item.assignedTo?.id)?.name)} work so far.
            </p>
          </>}
          {usage && <p>{usageLimitNote(usage)}</p>}
          {/* Usage limits can require a choice before any retry is spent. */}
          {action.kind === "recovery" && !usage && <>
            <p>Orchestra tried every recovery step your limits allow (retries, fresh subagents, a restart) and stopped trying on its own. Choose how to go on, or tell the Agent.</p>
            <p className="action-flyout__caption">
              A restart keeps {((name) => name === undefined ? "the" : `${name}'s`)(findTeamAgent(agents, action.item.assignedTo?.id)?.name)} work so far.
            </p>
          </>}
          {action.kind === "question" && ((question, written) => <>
            <p className="action-flyout__caption">{paused ? "The project is paused. Your answer reaches the Agent when you resume it."
              : "The Agent is waiting for your answer."}</p>
            {question.choices !== undefined && onQuestionAnswer !== undefined && (
              <ol className="action-flyout__options">
                {question.choices.map((choice, position) => (
                  <li key={choice}>
                    <button type="button" disabled={pending || decisionsDisabled} onClick={() => void pickChoice(question, choice)}>
                      <span className="action-flyout__number" aria-hidden="true">{position + 1}</span>
                      <span className="action-flyout__option">{choice}</span>
                    </button>
                  </li>
                ))}
              </ol>
            )}
            {onQuestionAnswer !== undefined && (question.choices === undefined
              ? <textarea className="action-flyout__note" aria-label="Your answer" placeholder="Your answer" rows={3} maxLength={2000} value={written}
                onChange={(event) => { const value = event.target.value; setNotes((current) => ({ ...current, [question.questionId]: value })); }} />
              : <input type="text" className="action-flyout__note" aria-label="Note or your own answer" placeholder="Add a note, or write your own answer"
                maxLength={2000} value={written}
                onChange={(event) => { const value = event.target.value; setNotes((current) => ({ ...current, [question.questionId]: value })); }} />)}
          </>)(action.question, notes[action.question.questionId] ?? "")}
          {action.kind === "task" && <>
            {action.task.doneWhen !== "" && <p>{action.task.doneWhen}</p>}
            {action.task.choices !== undefined && onPlanDecision !== undefined && (
              <ol className="action-flyout__options">
                {action.task.choices.map((choice, position) => (
                  <li key={choice}>
                    <button type="button" disabled={pending || decisionsDisabled} onClick={() => void complete(action.task, choice)}>
                      <span className="action-flyout__number" aria-hidden="true">{position + 1}</span>
                      <span className="action-flyout__option">{choice}</span>
                    </button>
                  </li>
                ))}
              </ol>
            )}
            {onPlanDecision !== undefined && (
              <input type="text" className="action-flyout__note" aria-label={`Note for ${action.task.title}`} placeholder="Add a note (optional)"
                maxLength={280} value={notes[action.task.taskId] ?? ""}
                onChange={(event) => { const value = event.target.value; setNotes((current) => ({ ...current, [action.task.taskId]: value })); }} />
            )}
          </>}
        </div>
      )}
      {!collapsed && (
        <div className="action-flyout__decide">
          {action.kind === "assets" && openAssets && <footer className="action-flyout__actions">
            <span className="action-flyout__spacer" />
            <button type="button" className="action-flyout__primary" disabled={decisionsDisabled} onClick={() => openAssets()}>Review assets</button>
          </footer>}
          {action.kind === "review" && defaultLine}
          {action.kind === "review" && (feedback !== undefined ? (
            <footer className="action-flyout__actions">
              <span className="action-flyout__spacer" />
              <button type="button" disabled={pending} onClick={() => setFeedback(undefined)}>Cancel</button>
              <button type="submit" form={feedbackFormId} className="action-flyout__primary" disabled={pending || decisionsDisabled || feedback.trim() === ""}>Send back for another round</button>
            </footer>
          ) : <>
            <footer className="action-flyout__actions">
              {openPlan}
              <span className="action-flyout__spacer" />
              {onPlanDecision !== undefined && plan !== undefined && <>
                <button type="button" disabled={pending || decisionsDisabled} onClick={() => setFeedback("")}>Another round…</button>
                <button type="button" className="action-flyout__primary" disabled={pending || decisionsDisabled}
                  onClick={() => void decidePlan({ kind: "stage", expectedVersion: plan.version, stageId: action.review.stageId,
                    approvalId: action.review.approvalId, decision: "approve" })}>
                  {action.review.stageId === plan.phases[0]?.id ? "Approve and accept the plan" : "Approve and continue"}
                </button>
              </>}
            </footer>
          </>)}
          {action.kind === "proposal" && <>
            {defaultLine}
            <footer className="action-flyout__actions">
              {openPlan}
              <span className="action-flyout__spacer" />
              {onPlanDecision !== undefined && plan !== undefined && <>
                <button type="button" disabled={pending || decisionsDisabled}
                  onClick={() => void decidePlan({ kind: "proposal", expectedVersion: plan.version, proposalId: action.proposal.proposalId, decision: "decline" })}>Decline</button>
                <button type="button" className="action-flyout__primary" disabled={pending || decisionsDisabled}
                  onClick={() => void decidePlan({ kind: "proposal", expectedVersion: plan.version, proposalId: action.proposal.proposalId, decision: "accept" })}>Accept change</button>
              </>}
            </footer>
          </>}
          {action.kind === "takeover" && <>
            {defaultLine}
            <footer className="action-flyout__actions">
              <span className="action-flyout__spacer" />
              {onTakeoverDecision !== undefined && <>
                <button type="button" disabled={pending || decisionsDisabled}
                  onClick={() => void send(() => onTakeoverDecision({ taskId: action.item.id, expectedVersion: action.item.version, decision: "decline" }))}>Decline</button>
                {action.item.agentTakeover === true && agentId !== undefined && action.item.takeover!.profileId !== agentId &&
                  <button type="button" disabled={pending || decisionsDisabled}
                    onClick={() => void send(() => onTakeoverDecision({ taskId: action.item.id, expectedVersion: action.item.version, decision: "agent" }))}>Let the Agent take over</button>}
                <button type="button" className="action-flyout__primary" disabled={pending || decisionsDisabled}
                  onClick={() => void send(() => onTakeoverDecision({ taskId: action.item.id, expectedVersion: action.item.version, decision: "allow" }))}>Allow</button>
              </>}
            </footer>
          </>}
          {action.kind === "recovery" && usage && (
            <footer className="action-flyout__actions">
              <UsageLimitActions key={usage.id + ":" + usage.version} item={usage} disabled={pending || decisionsDisabled || paused}
                owner={findTeamAgent(agents, usage.assignedTo?.id)?.name} onOpenTask={onOpenTask}
                onTakeoverDecision={onTakeoverDecision} onReset={onReset} />
            </footer>
          )}
          {action.kind === "recovery" && !usage && (
            <footer className="action-flyout__actions">
              <span className="action-flyout__spacer" />
              {onTakeoverDecision !== undefined && action.item.agentTakeover === true &&
                <button type="button" disabled={pending || decisionsDisabled}
                  onClick={() => void send(() => onTakeoverDecision({ taskId: action.item.id, expectedVersion: action.item.version, decision: "agent" }))}>Let the Agent take over</button>}
              {onReset !== undefined &&
                <button type="button" className="action-flyout__primary" disabled={pending || decisionsDisabled}
                  onClick={() => void send(() => onReset({ taskIds: [action.item.id] }))}>Restart with a new subagent</button>}
            </footer>
          )}
          {action.kind === "question" && ((question, written) => <>
            {defaultLine}
            <footer className="action-flyout__actions">
              {onQuestionAnswer !== undefined && (
                <button type="button" className="action-flyout__link" disabled={pending || decisionsDisabled} onClick={() => void answerQuestion(question, { kind: "skip" })}>Skip</button>
              )}
              <span className="action-flyout__spacer" />
              {onQuestionAnswer !== undefined && (
                <button type="button" className="action-flyout__primary" disabled={pending || decisionsDisabled || written.trim() === ""}
                  onClick={() => void answerQuestion(question, { kind: "text", text: written.trim() })}>Send</button>
              )}
            </footer>
          </>)(action.question, notes[action.question.questionId] ?? "")}
          {action.kind === "task" && <>
            {defaultLine}
            <footer className="action-flyout__actions">
              {openPlan}
              <span className="action-flyout__spacer" />
              {action.task.choices === undefined && onPlanDecision !== undefined && (
                <button type="button" className="action-flyout__primary" disabled={pending || decisionsDisabled} onClick={() => void complete(action.task)}>Mark done</button>
              )}
            </footer>
          </>}
        </div>
      )}
    </section>
  );
}
