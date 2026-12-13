/** Shared project review lifecycle. Adapter-specific inspection is lazy and independent of the approval record. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReviewCandidate, ReviewCommand, ReviewLibrary, ReviewSelection, ReviewSource } from "@orchestra/schemas/wire/artifact-review";
import { artifactReviewClient, reviewFormat, type ArtifactReviewPort } from "../client/artifact-review.js";
import type { ConnectionBootstrap } from "../shell/ports.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import { AssetLibrary, fileKey } from "./AssetLibrary.js";
import { ArtifactInspector } from "./ArtifactInspector.js";
import type { Message, ReviewDraft, SaveReview } from "./ArtifactReviewPanel.js";
import type { BoardDraft } from "./video-storyboard.js";
import "./artifact-review.css";

interface Props {
  readonly projectId: string;
  readonly bootstrap: ConnectionBootstrap;
  readonly client?: ArtifactReviewPort;
  readonly initial: { readonly source?: ReviewSource };
  readonly dock: { readonly hidden: boolean; readonly onHiddenChange: (hidden: boolean) => void };
  readonly onBack: () => void;
  readonly onClose: (() => void) | undefined;
  readonly canNotify: boolean;
  readonly commands: Pick<Partial<ProjectCockpitCommands>, "sendMessage" | "uploadAttachment">;
}

type Target = ReviewCandidate | ReviewSelection;
type PendingMessage = { message: Message; attempted: boolean; draft?: BoardDraft };

// Only the summary is saved as feedback. Retain one unconfirmed request per project
// across visits to Assets in this app session. Never write scene data to browser storage.
const pendingVideos = new WeakMap<ConnectionBootstrap, Map<string, PendingMessage>>();

function resolve(library: ReviewLibrary, target: Target | undefined) {
  if (!target) return;
  for (const asset of library.assets) {
    const file = asset.revisions.find(v => "assetId" in target
      ? asset.id === target.assetId && v.revision === target.revision : fileKey(v) === fileKey(target));
    if (file) return { asset, file };
  }
  // A delivery link may point beyond the discovery window. The file route still checks all four coordinates.
  if ("path" in target) return { file: library.candidates.find(c => fileKey(c) === fileKey(target)) ?? target };
}

function message(error: unknown) {
  return error instanceof Error && /^(?:The |This |Check |Review )/u.test(error.message) ? error.message :
    "The local service did not confirm this request. Check the connection and retry.";
}

/** A new project always starts a new review session. While open, preserve unrelated Chat drafts and screen edits. */
export default function ArtifactReviewWorkspace({ projectId, bootstrap, client: injected, initial, dock,
  onBack, onClose, canNotify, commands }: Props) {
  const client = useMemo(() => injected ?? artifactReviewClient(bootstrap, projectId),
    [projectId, injected, bootstrap.serviceBaseUrl, bootstrap.sessionAuthorization]);
  const [library, setLibrary] = useState<ReviewLibrary>();
  const [target, setTarget] = useState<Target>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState<PendingMessage | undefined>(() => pendingVideos.get(bootstrap)?.get(projectId));
  const drafts = useMemo(() => new Map<string, ReviewDraft>(), [client, projectId]);
  const storyboards = useMemo(() => {
    const saved = pendingVideos.get(bootstrap)?.get(projectId);
    const boards = new Map<string, BoardDraft>();
    if (saved?.draft && saved.message.storyboard) boards.set(saved.message.storyboard.identity, saved.draft);
    return boards;
  }, [client, projectId]);
  const retry = useRef<{ token: string; command: ReviewCommand } | undefined>(undefined);
  const reading = useRef<AbortController | undefined>(undefined);
  const saving = useRef<AbortController | undefined>(undefined);
  const active = useRef(false);
  const delivery = useRef({ commands, canNotify });
  delivery.current = { commands, canNotify };

  const refresh = useCallback(() => {
    if (saving.current) return;
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    setBusy(true); setError(""); setNotice("");
    void client.list(controller.signal).then(result => {
      if (!controller.signal.aborted) setLibrary(result);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(message(reason));
    }).finally(() => {
      if (!controller.signal.aborted) { setBusy(false); reading.current = undefined; }
    });
  }, [client]);
  useEffect(() => {
    active.current = true;
    refresh();
    return () => {
      active.current = false;
      reading.current?.abort(); saving.current?.abort(); saving.current = undefined;
    };
  }, [refresh]);
  useEffect(() => {
    setNotice("");
    setTarget(initial.source ? { ...initial.source, title: initial.source.path.split("/").at(-1)! } : undefined);
    if (!dock.hidden) dock.onHiddenChange(true);
  }, [initial]);

  // A saved decision and its human message have separate receipts. Retrying a message never repeats approval.
  async function tell(item: Message): Promise<"sent" | "unsent" | "uncertain"> {
    let attempted = false;
    try {
      if (!delivery.current.canNotify || !delivery.current.commands.sendMessage) return "unsent";
      if (item.image && !item.attachmentId) {
        const frame = new File([item.image], "review-view.png", { type: "image/png" });
        const uploaded = await delivery.current.commands.uploadAttachment?.(frame);
        if (!uploaded) return "unsent";
        item.attachmentId = uploaded.attachmentId;
      }
      if (!active.current || !delivery.current.canNotify || !delivery.current.commands.sendMessage) return "unsent";
      attempted = true;
      return await delivery.current.commands.sendMessage(item.text, item.attachmentId ? [item.attachmentId] : []) ? "sent" : "uncertain";
    } catch { return attempted ? "uncertain" : "unsent"; }
  }

  function hold(item: Message, attempted: boolean) {
    const next: PendingMessage = { message: item, attempted };
    if (item.storyboard) {
      next.draft = storyboards.get(item.storyboard.identity);
      const projectRequests = pendingVideos.get(bootstrap) ?? new Map<string, PendingMessage>();
      projectRequests.set(projectId, next);
      pendingVideos.set(bootstrap, projectRequests);
    }
    setPending(next);
  }

  function finishPending(sent: boolean) {
    const key = pending?.message.storyboard?.identity;
    if (key && pending) {
      pendingVideos.get(bootstrap)?.delete(projectId);
      if (sent && pending.draft) storyboards.set(key, { ...pending.draft, submitted: true });
    }
    setPending(undefined);
  }

  const send = async (item: Message) => {
    if (saving.current || reading.current) return false;
    setBusy(true); setError(""); setNotice("");
    const outcome = await tell(item);
    if (active.current) {
      if (outcome === "sent") { finishPending(true); setNotice("Sent to the Manager in Chat."); }
      else if (pending) hold(item, pending.attempted || outcome === "uncertain");
      else setError(outcome === "unsent" ? "Message not sent. Try again when Project Chat is ready."
        : "Chat did not confirm delivery. Check Chat before retrying.");
      setBusy(false);
    }
    return outcome === "sent";
  };
  const save: SaveReview = async (action, notification) => {
    if (saving.current || reading.current || !library || (notification && pending)) return;
    const controller = new AbortController();
    saving.current = controller;
    setBusy(true); setNotice(""); setError("");
    const token = JSON.stringify([action, library.version]);
    if (retry.current?.token !== token) retry.current = { token,
      command: { ...action, clientRef: crypto.randomUUID(), expectedVersion: library.version } };
    try {
      const result = await client.decide(retry.current.command, controller.signal);
      if (controller.signal.aborted) return;
      retry.current = undefined;
      setLibrary(result);
      const label = action.action === "approve" ? "Approval saved." : action.action === "feedback" ? "Feedback saved." :
        action.action === "restore" ? "Restored as a new draft." : action.action === "style" ? "Project style saved." :
        action.action === "reject" ? "Draft rejected." : "Version saved for review.";
      if (notification) {
        const outcome = await tell(notification);
        if (outcome === "sent") setNotice(label + " Sent to the Manager in Chat.");
        else {
          setNotice(label);
          hold(notification, outcome === "uncertain");
          // The storyboard editor marks a request sent only after the full edits reach Chat.
          if (notification.storyboard) return;
        }
      } else setNotice(label);
      return result;
    } catch (reason) {
      if (!controller.signal.aborted) setError(message(reason));
    } finally {
      if (!controller.signal.aborted) { saving.current = undefined; setBusy(false); }
    }
  };
  const open = (next?: Target) => { setTarget(next); setError(""); setNotice(""); };
  const subject = library && resolve(library, target);
  return <section className="plan-workspace ar-workspace" aria-label="Assets">
    <div className="ar-row ar-top">
      <button type="button" onClick={onBack} disabled={busy}>Design</button>
      <span aria-hidden="true">/</span>
      {subject ? <button type="button" disabled={busy} onClick={() => open()}>Assets</button> : <strong>Assets</strong>}
      {subject && <span className="ar-crumb">/ &nbsp;{subject.asset?.name ??
        ("title" in subject.file && reviewFormat(subject.file.path)?.kind === "studio" ? subject.file.title : subject.file.path.split("/").at(-1))}</span>}
      <span className="ar-grow" />
      <button type="button" disabled={busy} onClick={refresh}>{busy ? "Working…" : "Refresh"}</button>
      {onClose && <button type="button" aria-label="Close Design mode" disabled={busy} onClick={onClose}>×</button>}
    </div>
    <h1 className="sr-only">Project asset library and reviews</h1>
    {notice && <p className="ar-notice" role="status">{notice}</p>}
    {error && <p className="ar-warning" role="alert">{error}</p>}
    {pending && <div className="ar-warning ar-row" role="alert">
      {pending.message.storyboard && <strong>{pending.message.storyboard.label}</strong>}
      {pending.attempted ? "Manager notification unconfirmed. Check Chat before retrying."
        : pending.message.storyboard ? "Only the summary is saved. Send the edits when Project Chat is ready."
        : "Message not sent. Send it when Project Chat is ready or keep the saved decision only."}
      <button type="button" disabled={!canNotify || busy} onClick={() => void send(pending.message)}>
        {pending.attempted ? "Retry message" : "Send message"}
      </button>
      <button type="button" disabled={busy} onClick={() => finishPending(false)}>
        {pending.message.storyboard ? "Discard pending message" : "Keep decision only"}
      </button>
    </div>}
    <fieldset className="ar-body" disabled={busy || !!pending} aria-busy={busy}>
      <legend className="sr-only">Artifact review</legend>
      {!library ? <p role="status">{busy ? "Opening saved assets…" : "Refresh to open the library."}</p>
        : subject ? <ArtifactInspector key={subject.asset ? subject.asset.id + "/" + subject.file.revision : fileKey(subject.file)}
          subject={subject} library={library} client={client} open={open} save={save} drafts={drafts} storyboards={storyboards}
          canShare={!!commands.uploadAttachment} />
        : <AssetLibrary library={library} client={client} open={open} inspect={open} save={save}
          request={brief => send({ text: "Create the requested assets for review in Design. Use the saved project style in review_assets where relevant. Return the assets and editable sources in Task Output. Wait for my review before using them in implementation.\n\n" + brief })} />}
    </fieldset>
  </section>;
}
