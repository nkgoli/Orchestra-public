/** Display typed Task notification metadata alongside the submitted report, retaining the distinction between a submission, a blocker and accepted completion. */
import { useState } from "react";
import type { MessageEntry } from "../core/chat-activity.js";
import type { ProjectArtifactCitation } from "../core/workspace-tabs.js";
import { ConversationMarkdown } from "./ConversationMarkdown.js";

/** UI-121/131/157: present typed notifications, never infer acceptance from prose. */
export function TaskUpdateMessage({ entry, onOpenLink, onReply, ...openers }: {
  readonly onOpenArtifact?: (artifact: ProjectArtifactCitation) => void;
  readonly onOpenSavedFile?: (reference: string) => void;
  readonly entry: MessageEntry;
  readonly onOpenLink: (href: string) => void;
  readonly onReply?: () => void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const update = entry.taskUpdate;
  if (update === undefined || entry.author.kind !== "agent") return null;
  /** Use the recorded audience and notification kind to label delivery; mention text is not routing authority. */
  const notice = update.audience === "human" ? {
    submission: "Result submitted",
    question: "Question for you",
    blocked: "Blocker reported to you",
    progress: "Progress update",
    proposal: "Response to your question",
  }[update.kind] : {
    submission: "Result submitted to Agent",
    question: "Question for Agent",
    blocked: "Blocker reported to Agent",
    progress: "Progress update",
    proposal: "Follow-up proposed to Agent",
  }[update.kind];

  return (
    <section className="task-update" aria-label="Task update">
      <h3 className="task-update__title">{update.workItemTitle ?? "Task update"}</h3>
      <p className="task-update__notice">{notice}</p>
      {update.repositoryDelivery === "uncommitted" && <p className="task-update__notice">
        Edits left uncommitted. They are saved in the task checkout and are not ready to merge.
      </p>}
      <ConversationMarkdown source={update.summary} onOpenLink={onOpenLink} {...openers} />
      {onReply !== undefined && ["question", "blocked", "submission"].includes(update.kind) &&
        <button type="button" className="task-update__reply" onClick={onReply}>Reply</button>}
      <details
        className="task-update__details"
        open={detailsOpen}
        onToggle={(event) => setDetailsOpen(event.currentTarget.open)}
      >
        <summary>Technical details</summary>
        {detailsOpen && <div className="task-update__original">
          <dl>
            <dt>Task ID</dt>
            <dd><code>{update.workItemId}</code></dd>
          </dl>
          <p className="task-update__original-label">Original report</p>
          <ConversationMarkdown source={entry.body} onOpenLink={onOpenLink} {...openers} />
        </div>}
      </details>
    </section>
  );
}
