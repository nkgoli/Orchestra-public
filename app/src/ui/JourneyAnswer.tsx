/** Keep a reply local to the displayed request. Only the service can settle it or advance work. */
import { useId, useRef, useState } from "react";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import type { JourneyReply } from "./journey-activity.js";
import "./journey-answer.css";

/** Answer in place, keeping the draft through connection changes and unconfirmed sends. */
export function JourneyAnswer({ request, deadline, disabled, paused, onOpenChat }: {
  readonly request: JourneyReply;
  readonly onOpenChat?: () => void;
  readonly deadline: string | undefined;
  readonly disabled: boolean;
  readonly paused: boolean;
}) {
  const promptId = useId();
  const [choice, setChoice] = useState<string>();
  const [draft, setDraft] = useState("");
  const [state, setState] = useState<"editing" | "sending" | "failed" | "sent" | "skipped">("editing");
  const inFlight = useRef(false);
  const question = request.kind === "question";
  const choices = question ? request.question.choices : request.task.choices;
  const selected = choice !== undefined && choices?.includes(choice) ? choice : undefined;
  const note = draft.trim();
  const canSend = selected !== undefined || (question && note !== "");
  const locked = disabled || state === "sending";

  async function submit(skip = false) {
    if (locked || inFlight.current || (!skip && !canSend)) return;
    inFlight.current = true;
    setState("sending");
    const extra = note ? { note } : {};
    try {
      const sent = request.kind === "question"
        ? await request.send({ questionId: request.question.questionId, answer: skip ? { kind: "skip" }
          : selected === undefined ? { kind: "text", text: note } : { kind: "choice", choice: selected, ...extra } })
        : selected !== undefined && await request.send({ kind: "edit", expectedVersion: request.version,
          ops: [{ op: "completeTask", taskId: request.task.taskId, choice: selected, ...extra }] });
      // A receipt can arrive before the next project update. Never offer a second send in that gap.
      if (sent) { setState(skip ? "skipped" : "sent"); return; }
    } catch {
      // The command layer reports the diagnostic. Leave the original answer available for retry.
    }
    inFlight.current = false;
    setState("failed");
  }

  if (state === "sent" || state === "skipped") {
    return <p className="journey-answer" role="status">{state === "skipped" ? "Question skipped." : paused
      ? "Answer saved. Resume the project to continue." : "Answer sent."}</p>;
  }
  const field = !question || selected !== undefined ? "Add a note (optional)" : choices?.length ? "Or write your own answer" : "Your answer";
  return <form className="journey-answer" aria-labelledby={promptId} aria-busy={state === "sending"}
    onSubmit={event => { event.preventDefault(); void submit(); }}>
    <div id={promptId} className="journey-answer__prompt" aria-live="polite">{question ? request.question.question : request.task.title}</div>
    {!question && request.task.doneWhen && <div className="journey-answer__hint">{request.task.doneWhen}</div>}
    {!!choices?.length && <div role="group" aria-labelledby={promptId} className="journey-answer__options">
      {choices.map((option, index) => <button key={option} type="button" aria-pressed={selected === option}
        disabled={locked} onClick={() => setChoice(selected === option ? undefined : option)}>
        <span aria-hidden="true">{selected === option ? <FactoryIcon name="check" size={14} /> : index + 1}</span>
        {option}
      </button>)}
    </div>}
    <textarea aria-label={field} placeholder={field}
      maxLength={question ? 2000 : 280} rows={choices?.length ? 2 : 3} value={draft} readOnly={state === "sending"}
      onChange={event => setDraft(event.currentTarget.value)}
      onKeyDown={event => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
          event.preventDefault();
          void submit();
        }
      }} />
    {state === "failed" && <div role="alert">Couldn’t confirm delivery. Your answer is still here. Try again.</div>}
    <div className="journey-answer__footer">
      {paused ? <span>Resume the project to continue after answering.</span> : deadline && <span>{deadline}</span>}
      <div>
        {onOpenChat && <button type="button" className="journey-answer__chat" aria-label="Open chat" onClick={onOpenChat}>
          <FactoryIcon name="messages" size={16} /><span>Open chat</span>
        </button>}
        {question && <button type="button" disabled={locked} onClick={() => void submit(true)}>Skip</button>}
        <button className="journey-answer__send" type="submit" disabled={locked || !canSend}>
          <FactoryIcon name="send" size={16} />{state === "sending" ? "Sending…" : question ? "Send answer" : "Submit choice"}
        </button>
      </div>
    </div>
  </form>;
}
