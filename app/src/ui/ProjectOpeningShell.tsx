/** Show the project frame immediately while its authenticated workspace and conversation load. */
import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import type { ChatHistoryPage } from "../core/chat-activity.js";
import { ApplicationMenuBar } from "./ApplicationMenuBar.js";
import { ExpandableText } from "./ExpandableText.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { needsFullComposer, useHumanChatDraft, useOpeningDraftFocus, type HumanChatDraftSource } from "./human-chat-draft.js";
import { WorkspaceViewTabs } from "./WorkspaceViewTabs.js";
import "./project-opening.css";

interface OpeningChatProps {
  readonly draftSource?: HumanChatDraftSource | undefined;
  readonly messages?: ChatHistoryPage["messages"] | undefined;
  readonly onSend?: ((content: string) => void) | undefined;
  readonly onResume?: (() => void) | undefined;
  readonly resuming?: boolean;
  readonly failure?: string | undefined;
  readonly outgoing?: readonly import("./outgoing-chat-message.js").OutgoingChatMessage[];
  readonly children?: ReactNode;
}

/** Show controls only when the authenticated opening read provides current room state. */
export function ProjectOpeningChat({ draftSource, messages, children, onSend, onResume, resuming, failure, outgoing }: OpeningChatProps) {
  const statusId = useId();
  const timeline = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    if (timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [messages, outgoing?.length]);
  return <section className="factory-chat project-opening__chat" aria-label="Project Chat">
    <h1 className="sr-only">Project Chat</h1>
    {messages !== undefined && <ol ref={timeline} className="factory-chat__timeline" aria-label="Project Chat activity">
      {messages.map(entry => entry.kind === "message" &&
        <li key={entry.eventId} className={entry.author.kind === "human" ? "factory-chat__timeline-item--human" : undefined}>
          <article className={entry.author.kind === "human" ? "factory-message factory-message--human" : "factory-message factory-message--team"}>
            <span className="factory-message__avatar-spacer" aria-hidden="true" />
            <div>
              <header className={entry.author.kind === "human" ? "sr-only" : undefined}><strong>{entry.author.displayName}</strong></header>
              {entry.provenance && <small>Untrusted {entry.provenance} content</small>}
              <ExpandableText source={entry.body} />
              {entry.attachments?.map(file => <span key={file.attachmentId} className="project-opening__attachment">{file.safeName}</span>)}
            </div>
          </article>
        </li>)}
      {outgoing?.map(entry => <li key={entry.idempotencyKey} className="factory-chat__timeline-item--human"><p className="factory-message factory-message--human">{entry.content}</p></li>)}
    </ol>}
    <div className="project-opening__status" id={statusId}>
      {children ?? <p role="status">{messages === undefined ? "Loading conversation…" : "Opening workspace…"}</p>}
    </div>
    {onResume && <div className="foundation__actions"><button type="button" disabled={resuming} onClick={() => onResume()}>{resuming ? "Resuming…" : "Resume project"}</button></div>}
    {failure && <p role="alert">{failure}</p>}
    <OpeningComposer draftSource={draftSource} onSend={onSend} sending={outgoing?.some(entry => entry.state === "sending") ?? false} statusId={statusId} />
  </section>;
}

/** Subscribe only the input to keystrokes while the initial conversation remains on screen. */
function OpeningComposer({ draftSource, statusId, onSend, sending }: Pick<OpeningChatProps, "draftSource" | "onSend"> & { statusId: string; sending: boolean }) {
  const restoring = draftSource && needsFullComposer(draftSource);
  const available = restoring ? undefined : draftSource;
  const { draft } = useHumanChatDraft(available, "");
  const input = useRef<HTMLTextAreaElement>(null);
  useOpeningDraftFocus(available, input, true);
  const submit = () => {
    const text = available?.getSnapshot().draft;
    if (!onSend || !text?.trim() || sending) return;
    onSend(text);
  };
  return <div className="factory-chat__composer">
    <div className="factory-chat__composer-row">
      <button type="button" className="factory-chat__attach-button" disabled aria-label="Attach files"><FactoryIcon name="plus" size={22} /></button>
      <textarea ref={input} aria-label="Message Project Chat" aria-describedby={statusId} rows={1}
        placeholder={restoring ? "Restoring your draft…" : "Message #Project Chat"} disabled={!available} value={draft}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submit(); }
        }} onChange={event => available?.change(event.currentTarget.value)} />
      <button type="button" className="factory-chat__send-button" disabled={!onSend || sending || !draft.trim()} onClick={() => void submit()} aria-label="Send"><FactoryIcon name="send" /></button>
    </div>
  </div>;
}

/** Reuse workspace navigation and chat styling while the selected project's controls connect. */
export function ProjectOpeningShell({ projectName, ...chat }: OpeningChatProps & { readonly projectName?: string | undefined }) {
  return <ApplicationMenuBar>
    <div className="factory-workspace project-opening">
      <nav className="factory-rail" aria-label="Workspace">
        <div className="factory-rail__project-brand">
          <FactoryIcon name="bot" size={22} /><strong title={projectName ?? "Orchestra"}>{projectName ?? "Orchestra"}</strong>
        </div>
        <div className="factory-rail__channels">
          <h2>Workspace</h2>
          <button type="button" disabled aria-label="Project Chat" aria-current="page"><FactoryIcon name="messages" /><span>Project Chat</span></button>
          <button type="button" disabled aria-label="Work"><FactoryIcon name="folder" /><span>Work</span></button>
          <button type="button" disabled aria-label="Team setup"><FactoryIcon name="users" /><span>Team setup</span></button>
        </div>
      </nav>
      <main className="factory-workspace__stage">
        <header className="workspace-toolbar" aria-label="Workspace controls" aria-busy="true">
          <div className="workspace-toolbar__breadcrumb">
            <FactoryIcon name="folder" size={14} /><span title={projectName}>{projectName ?? "Project"}</span>
          </div>
          <WorkspaceViewTabs pending view="chat" agentReady={false} />
        </header>
        <div className="factory-workspace__content"><ProjectOpeningChat {...chat} /></div>
      </main>
    </div>
  </ApplicationMenuBar>;
}
