/** UI-174: one touch-friendly main chat, with fixed target and service-authored responses/decisions. */
import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from "react";
import type { MessageEntry, RemoteChatProjection } from "@orchestra/schemas/wire/remote-chat";
import { AgentProgressLine } from "../ui/AgentProgressLine.js";
import { ChatImageGallery } from "../ui/ChatImageGallery.js";
import { formatCommittedInstant } from "../ui/committed-instant.js";
import { ConversationMarkdown } from "../ui/ConversationMarkdown.js";
import { FactoryIcon } from "../ui/FactoryWorkspaceShared.js";
import { RemoteChatClient } from "./client.js";
import { agentChatInputTarget } from "../core/agent-chat-input.js";
import { RemoteDecisions } from "./RemoteDecisions.js";
import { RemoteAgentProgress } from "./RemoteAgentProgress.js";
import { pairingTokenFromInput } from "./pairing.js";
import { useRemoteChat, type RemoteConnectionState } from "./use-remote-chat.js";

const CONNECTION_LABEL: Readonly<Record<RemoteConnectionState, string>> = {
  unpaired: "Not paired", pairing: "Pairing…", connecting: "Connecting…", online: "Connected",
  offline: "Disconnected", expired: "Pairing expired", revoked: "Access revoked", error: "Connection unavailable",
};
const WORKING = new Set(["responding", "working", "checking", "recovering"]);

export function RemoteChatApp({ initialPairingToken, client: suppliedClient }: {
  readonly initialPairingToken?: string;
  readonly client?: RemoteChatClient;
}) {
  const client = useRef(suppliedClient ?? new RemoteChatClient()).current;
  const chat = useRemoteChat(client, initialPairingToken);
  const [pairingInput, setPairingInput] = useState("");
  const [pairingError, setPairingError] = useState<string>();
  const [draft, setDraft] = useState("");
  const endOfChat = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const projection = chat.projection;
  const mainAgent = projection?.mainAgent;
  const chatControl = agentChatInputTarget(mainAgent?.id, mainAgent?.control);
  const agentWorking = mainAgent !== undefined && WORKING.has(mainAgent.status);
  const sendReady = chat.canSubmit && projection !== undefined &&
    (projection.managerCommunication === undefined || ["ready", "responding"].includes(projection.managerCommunication.state));
  const latest = `${chat.entries.at(-1)?.eventId ?? ""}:${projection?.provisional.at(-1)?.summary ?? ""}:${mainAgent?.liveStream?.at(-1)?.body ?? ""}:${projection?.chatImageGallery?.images.at(-1)?.imageId ?? ""}`;
  useEffect(() => {
    const observeScroll = () => { followLatest.current = document.documentElement.scrollHeight - window.scrollY - window.innerHeight < 180; };
    window.addEventListener("scroll", observeScroll, { passive: true });
    return () => window.removeEventListener("scroll", observeScroll);
  }, []);
  useEffect(() => { if (followLatest.current) endOfChat.current?.scrollIntoView?.({ block: "end", behavior: "instant" }); }, [latest]);

  const pair = (event: FormEvent) => {
    event.preventDefault(); setPairingError(undefined);
    try {
      const token = pairingTokenFromInput(pairingInput, window.location.origin);
      setPairingInput(""); void chat.pair(token);
    } catch { setPairingError("Paste a pairing code or a link from this Orchestra gateway."); }
  };
  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (!sendReady || draft.trim() === "" || projection === undefined) return;
    const content = draft;
    const control = chatControl;
    if (await chat.runCommand("send", { content, expectedVersion: projection.selectedChannelVersion,
      ...(control === undefined ? {} : { agentInput: { mode: "steer", agentId: control.agentId,
        agentAttemptId: control.agentAttemptId, expectedVersion: control.version } }) })) {
      setDraft((current) => current === content ? "" : current);
    }
  };
  const stop = () => {
    const control = chatControl;
    if (control !== undefined) void chat.runCommand("stop", {
      agentId: control.agentId, agentAttemptId: control.agentAttemptId, expectedVersion: control.version,
    });
  };
  const connection = <span className="remote-chat__connection" data-state={chat.state} role="status"><i aria-hidden="true" />{CONNECTION_LABEL[chat.state]}</span>;

  return <main className="remote-chat">
    {chat.target === undefined ? <>
      <header className="remote-chat__header">
        <div className="remote-chat__brand">Orchestra<span>Main chat</span></div>
        {connection}
      </header>
      <section className="remote-chat__pair" aria-labelledby="remote-pair-title">
        <div className="remote-chat__pair-mark" aria-hidden="true">O</div>
        <h1 id="remote-pair-title">Your Agent, from anywhere.</h1>
        <p>Open a pairing link from your computer, or paste its code here. Your computer runs the work.</p>
        <form onSubmit={pair}>
          <label htmlFor="remote-pair-code">Pairing link or code</label>
          <input id="remote-pair-code" type="password" value={pairingInput} onChange={(event) => setPairingInput(event.target.value)}
            autoComplete="off" autoCapitalize="none" spellCheck={false} required maxLength={2048} disabled={chat.state === "pairing"} />
          <button className="remote-chat__primary" type="submit" disabled={chat.state === "pairing" || !pairingInput.trim()}>Connect to computer</button>
        </form>
        {pairingError && <p role="alert">{pairingError}</p>}
        {chat.notice && <p role="alert">{chat.notice.text}</p>}
        <small>Keep Orchestra and its bridge running on an awake, connected computer. Reloading this page requires a new pairing link.</small>
      </section>
    </> : <>
      {/* The paired page reads like Project Chat — one header, the conversation, the message box. */}
      <header className="remote-chat__header remote-chat__header--target" aria-label="Paired target">
        <FactoryIcon name="folder" size={17} />
        <div className="remote-chat__identity">
          <h1>{projection?.projectName ?? "Connecting to your project"}</h1>
          <p><span className="remote-chat__computer">{chat.target.computerId}</span>{connection}</p>
        </div>
        <button type="button" className="remote-chat__disconnect" onClick={() => { setDraft(""); void chat.disconnect(); }} disabled={chat.pending}>Disconnect</button>
      </header>
      <div className="remote-chat__column">
        {chat.state !== "online" && <div className="remote-chat__banner" role="status">
          <p>{chat.state === "expired" || chat.state === "revoked" ? "Create a new pairing link on your computer to reconnect."
            : "Waiting for your computer. The conversation below may be out of date. Requests cannot be sent while disconnected."}</p>
          <button type="button" onClick={() => void chat.refresh()}>Reconnect</button>
        </div>}
        {projection?.active === false && <div className="remote-chat__banner" role="status">This project is paused. Resume it on your computer before sending a request.</div>}
        {chat.notice && <div className="remote-chat__banner" role="alert" data-uncertain={chat.notice.uncertain}>
          <p>{chat.notice.text}</p>{chat.notice.requestId && <small>Request {chat.notice.requestId}</small>}
          <div className="remote-chat__actions"><button type="button" onClick={() => void chat.refresh()}>Refresh chat</button>
            <button type="button" disabled={chat.notice.uncertain && chat.state !== "online"}
              onClick={() => { if (chat.notice?.uncertain) setDraft(""); chat.dismissNotice(); }}>
              {chat.notice.uncertain ? "I checked the chat · clear draft" : "Dismiss"}</button></div>
        </div>}
        {projection?.agentProgress && <RemoteAgentProgress projection={projection.agentProgress} stale={chat.state !== "online"} />}
        <section className="remote-chat__conversation" aria-label="Main chat">
          {chat.hasEarlier && <button className="remote-chat__history" type="button" onClick={() => void chat.loadEarlier()}
            disabled={chat.state !== "online" || chat.loadingHistory}>{chat.loadingHistory ? "Loading…" : "Load earlier messages"}</button>}
          <ol className="remote-chat__transcript" aria-label="Chat messages" aria-live="off">
            {chat.entries.map((entry) => {
              const human = entry.kind === "message" && entry.author.kind === "human";
              return <li key={entry.eventId} className="remote-chat__message" data-human={human} data-kind={entry.kind}>
                {entry.kind === "message" && !human && <span className="remote-chat__avatar" aria-hidden="true"
                  style={{ "--agent-color": authorColor(entry, projection) } as CSSProperties}>{initial(entry.author.displayName)}</span>}
                <div className="remote-chat__message-body">
                  {entry.kind === "message" ? <>
                    <header className={human ? "sr-only" : undefined}><strong>{entry.author.displayName}</strong>
                      <time dateTime={entry.committedAt} title={entry.committedAt}>{formatCommittedInstant(entry.committedAt)}</time></header>
                    {entry.provenance && <small>Source: {entry.provenance}</small>}
                    <ConversationMarkdown source={entry.taskUpdate?.summary ?? entry.body} />
                    {entry.attachments?.map((attachment) => <small key={attachment.attachmentId}>{attachment.safeName} · view on computer</small>)}
                    {entry.agentInput && <small>Input {entry.agentInput.state}</small>}
                  </> : entry.kind === "approval" ? <><strong>Approval {entry.status}</strong><p>{entry.requestedAction}</p></>
                    : entry.kind === "stateTransition" ? <p>{entry.subjectLabel} · {entry.transitionLabel}</p>
                    : entry.kind === "toolGroup" ? <p>{entry.label}</p>
                    : <ConversationMarkdown source={entry.summary} />}
                </div>
              </li>;
            })}
            {chat.entries.length === 0 && <li className="remote-chat__empty">{projection === undefined ? "Loading your conversation…" : "Send your Agent a request to get started."}</li>}
          </ol>
          {projection?.chatImageGallery !== undefined && projection.chatImageGallery.totalCount > 0 &&
            <ChatImageGallery key={projection.chatImageGallery.galleryId} gallery={projection.chatImageGallery}
              loadImage={(image, signal) => client.loadImage(image, signal)} disabled={chat.state !== "online"} />}
          {projection?.provisional.map((entry) => <p className="remote-chat__provisional" key={entry.provisionalId}><small>Live · {entry.status}</small> {entry.summary}</p>)}
        </section>
      </div>
      <footer className="remote-chat__composer">
        {/* ADR-348: the same quiet progress line as Project Chat, with its steps on request. */}
        {agentWorking && <AgentProgressLine agentName={mainAgent.name} entries={publicActivity(projection!)}
          fallback={mainAgent.status === "recovering" ? "Recovering the current Task" : "Working on your request"}
          recovering={mainAgent.status === "recovering"}
          {...(projection?.managerCommunication?.state === "responding" && projection.managerCommunication.activity !== undefined
            ? { activity: projection.managerCommunication.activity } : {})}
          {...(projection?.managerCommunication?.state === "responding" ? { since: projection.managerCommunication.observedAt } : {})} />}
        {projection && <RemoteDecisions projection={projection} disabled={!chat.canSubmit} run={chat.runCommand} />}
        <form className="remote-chat__composer-box" onSubmit={(event) => void send(event)}>
          <label className="sr-only" htmlFor="remote-message">Message {mainAgent?.name ?? "your Agent"}</label>
          <textarea id="remote-message" rows={2} value={draft} onChange={(event) => setDraft(event.target.value)} maxLength={16000}
            placeholder={`Message ${mainAgent?.name ?? "your Agent"}`} disabled={!sendReady} />
          <div className="remote-chat__composer-actions"><small>Work stays on your computer.</small>
            {chatControl !== undefined && <button type="button" className="remote-chat__stop" onClick={stop} disabled={!chat.canSubmit}>Stop</button>}
            <button className="remote-chat__send" type="submit" title="Send request" disabled={!sendReady || !draft.trim()}>
              <FactoryIcon name="arrowRight" size={18} /><span className="sr-only">{chat.pending ? "Sending…" : "Send request"}</span>
            </button>
          </div>
        </form>
      </footer>
      {/* After the pinned message box, so following the latest scrolls to the page's end and keeps the newest message above the box. */}
      <div ref={endOfChat} />
    </>}
  </main>;
}

/** Keep only the existing public runtime lanes; model output never becomes a final answer. */
function publicActivity(projection: RemoteChatProjection) {
  return (projection.mainAgent?.liveStream ?? []).filter((entry) => entry.source === "runtime" &&
    ["assistantVisible", "publicCommentary", "toolActivity", "runtimeStatus"].includes(entry.kind));
}

/** The first character of a display name, kept whole when it is an emoji or other astral character. */
function initial(name: string): string {
  return (Array.from(name.trim())[0] ?? "").toUpperCase();
}

/** An agent's own projected colour, when its profile is among the paired project's agents. */
function authorColor(entry: MessageEntry, projection: RemoteChatProjection | undefined): string | undefined {
  if (entry.author.kind !== "agent") return undefined;
  const agentId = entry.author.attribution.logicalAgentId;
  return projection?.agentProgress?.agents.find((agent) => agent.id === agentId)?.color?.trim() || undefined;
}
