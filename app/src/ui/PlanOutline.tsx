/**
 * ADR-312 Outline: the plan in a few lines of text. The service projects the outline and turns
 * what the human types into the same typed edits as the board, applied as one edit so the Agent
 * hears of it once (UI-157). A draft survives plan updates until it is saved or discarded.
 */

import { useState } from "react";
import type { ProjectPlanDecision, WorkPlanProjection } from "../core/project-plan.js";

/** The editable outline of the plan, read-only without a decision port. */
export function PlanOutline({ plan, onPlanDecision }: {
  readonly plan: WorkPlanProjection;
  readonly onPlanDecision?: (decision: ProjectPlanDecision) => Promise<boolean>;
}) {
  const outline = plan.outline ?? "";
  // The draft keeps the plan version and outline it started from; a saved draft gives way to the next version.
  const [draft, setDraft] = useState<{ readonly version: number; readonly base: string; readonly text: string; readonly saved?: boolean }>();
  const [pending, setPending] = useState(false);
  if (draft?.saved === true && draft.version !== plan.version) setDraft(undefined);
  const text = draft?.text ?? outline;
  const changed = draft !== undefined && draft.saved !== true && draft.text !== draft.base;
  const stale = changed && draft.version !== plan.version;

  return (
    <form className="planning-outline" aria-label="Plan outline" onSubmit={(event) => {
      event.preventDefault();
      if (onPlanDecision === undefined || !changed) return;
      setPending(true);
      void onPlanDecision({ kind: "outline", expectedVersion: draft.version, text: draft.text })
        .then((accepted) => { if (accepted) setDraft({ ...draft, saved: true }); })
        .finally(() => setPending(false));
    }}>
      <p className="planning-review__caption">
        One line per phase, with its tasks indented below it. Mark a task (you) or (agent); other tasks go to the team. Lines you remove are removed.
      </p>
      <textarea value={text} spellCheck={false} rows={Math.min(24, Math.max(8, text.split("\n").length + 1))} aria-label="Plan outline text"
        readOnly={onPlanDecision === undefined}
        onChange={(event) => setDraft({ version: draft?.version ?? plan.version, base: draft?.base ?? outline, text: event.target.value })} />
      {stale && <p className="planning-details__note" role="status">The plan changed while you were editing. Discard your changes to see it.</p>}
      {onPlanDecision !== undefined && (
        <div className="planning-editor__actions">
          <button type="submit" disabled={pending || !changed}>Save outline</button>
          <button type="button" disabled={pending || !changed} onClick={() => setDraft(undefined)}>Discard changes</button>
        </div>
      )}
    </form>
  );
}
