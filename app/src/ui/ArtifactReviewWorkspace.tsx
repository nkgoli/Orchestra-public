/** Shared project review lifecycle. Adapter-specific inspection is lazy and independent of the approval record. */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReviewCandidate, ReviewCommand, ReviewLibrary, ReviewSelection, ReviewSource } from "@orchestra/schemas/wire/artifact-review";
import { artifactReviewClient, reviewFormat, type ArtifactReviewPort } from "../client/artifact-review.js";
import type { ConnectionBootstrap } from "../shell/ports.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import type { AssetWork } from "./asset-phases.js";
import { AssetLibrary, fileKey } from "./AssetLibrary.js";
import { ArtifactInspector } from "./ArtifactInspector.js";
import { APPROVAL_MESSAGE_LIMIT, type Message, type ReviewDraft, type SaveReview } from "./ArtifactReviewPanel.js";
import type { BoardDraft } from "./video-storyboard.js";
import "./artifact-review.css";

interface Props {
  readonly projectId: string;
  readonly bootstrap: ConnectionBootstrap;
  readonly client?: ArtifactReviewPort;
  readonly initial: { readonly source?: ReviewSource; readonly phaseId?: string };
  readonly work?: AssetWork | undefined;
  readonly dock: { readonly hidden: boolean; readonly onHiddenChange: (hidden: boolean) => void };
  readonly onBack: () => void;
  readonly onClose: (() => void) | undefined;
  readonly canNotify: boolean;
  readonly commands: Pick<Partial<ProjectCockpitCommands>, "sendMessage" | "uploadAttachment">;
}

type Target = ReviewCandidate | ReviewSelection;
type Approval = { selections: readonly ReviewSelection[]; expectedVersion: number };
type PendingMessage = { message: Message; attempted: boolean; draft?: BoardDraft; approval?: Approval; saving?: boolean; sending?: boolean };

// Chat and the review ledger have separate receipts. A response to an idempotent save may
// describe a newer decision. Never announce the original selection unless it is still approved.
function confirmed(library: ReviewLibrary, approval: Approval) {
  if (library.version <= approval.expectedVersion || !approval.selections.length) return false;
  const assets = new Map(library.assets.map(asset => [asset.id, asset]));
  return approval.selections.every(({ assetId, revision }) => {
    const asset = assets.get(assetId);
    return asset?.approvedRevision === revision && !asset.rejectedRevisions?.includes(revision) &&
      asset.revisions.some(item => item.revision === revision);
  });
}

// A send can settle after leaving Design. A returning view observes the same in-flight
// receipt, scoped to this desktop connection and project, without replaying the message.
function approvalSlot() {
  let current: PendingMessage | undefined;
  const listeners = new Set<() => void>();
  return {
    read: () => current,
    write(next?: PendingMessage) {
      current = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

const approvals = new WeakMap<ConnectionBootstrap, Map<string, ReturnType<typeof approvalSlot>>>();
function projectApproval(bootstrap: ConnectionBootstrap, projectId: string) {
  const projects = approvals.get(bootstrap) ?? new Map<string, ReturnType<typeof approvalSlot>>();
  const slot = projects.get(projectId) ?? approvalSlot();
  projects.set(projectId, slot);
  approvals.set(bootstrap, projects);
  return slot;
}

const changedApproval = "The selected versions are not all approved. Check the saved versions before notifying the Manager.";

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
export default function ArtifactReviewWorkspace({ projectId, bootstrap, client: injected, initial, work, dock,
  onBack, onClose, canNotify, commands }: Props) {
  const client = useMemo(() => injected ?? artifactReviewClient(bootstrap, projectId),
    [projectId, injected, bootstrap.serviceBaseUrl, bootstrap.sessionAuthorization]);
  const [library, setLibrary] = useState<ReviewLibrary>();
  const [target, setTarget] = useState<Target>();
  const [phaseId, setPhaseId] = useState(initial.phaseId ?? "");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const approval = useMemo(() => projectApproval(bootstrap, projectId), [bootstrap, projectId]);
  const outstanding = useSyncExternalStore(approval.subscribe, approval.read);
  const [otherPending, setOtherPending] = useState<PendingMessage | undefined>(() => pendingVideos.get(bootstrap)?.get(projectId));
  const pending = outstanding ?? otherPending;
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
      if (controller.signal.aborted) return;
      setLibrary(result);
      const saved = approval.read();
      if (saved?.approval && !saved.sending && !confirmed(result, saved.approval)) {
        approval.write();
        setError(changedApproval);
      }
    }).catch(reason => {
      if (!controller.signal.aborted) setError(message(reason));
    }).finally(() => {
      if (!controller.signal.aborted) { setBusy(false); reading.current = undefined; }
    });
  }, [client, approval]);
  useEffect(() => {
    active.current = true;
    // Returning during server-side file verification must not reconcile against the
    // pre-commit library. Wait for the original save, then fetch current decisions.
    let unsubscribe: (() => void) | undefined;
    if (approval.read()?.saving) {
      setBusy(true);
      unsubscribe = approval.subscribe(() => {
        if (approval.read()?.saving) return;
        unsubscribe?.();
        refresh();
      });
    } else refresh();
    return () => {
      unsubscribe?.();
      active.current = false;
      reading.current?.abort();
      if (!approval.read()?.saving) saving.current?.abort();
      saving.current = undefined;
    };
  }, [refresh, approval]);
  useEffect(() => {
    setNotice("");
    setPhaseId(initial.phaseId ?? "");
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
    setOtherPending(next);
  }

  function finishPending(sent: boolean) {
    if (pending?.approval) { approval.write(); return; }
    const key = pending?.message.storyboard?.identity;
    if (key && pending) {
      pendingVideos.get(bootstrap)?.delete(projectId);
      if (sent && pending.draft) storyboards.set(key, { ...pending.draft, submitted: true });
    }
    setOtherPending(undefined);
  }

  async function notifyApproval(receipt: PendingMessage) {
    approval.write({ ...receipt, sending: true });
    const outcome = await tell(receipt.message);
    approval.write(outcome === "sent" ? undefined : { ...receipt, attempted: receipt.attempted || outcome === "uncertain" });
    return outcome === "sent";
  }

  // The review may have changed while offline. Retry only the saved message, never the decision.
  async function retryApproval(receipt: PendingMessage) {
    if (!receipt.approval || receipt.sending || saving.current || reading.current || approval.read() !== receipt) return;
    const controller = new AbortController();
    reading.current = controller;
    setBusy(true); setError(""); setNotice("");
    try {
      const current = await client.list(controller.signal);
      if (controller.signal.aborted || approval.read() !== receipt) return;
      setLibrary(current);
      if (!confirmed(current, receipt.approval)) {
        approval.write();
        setError(changedApproval);
        return;
      }
      if (await notifyApproval(receipt)) setNotice("Sent to the Manager in Chat.");
    } catch (reason) {
      if (!controller.signal.aborted) setError(message(reason));
    } finally {
      if (!controller.signal.aborted) { reading.current = undefined; setBusy(false); }
    }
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
    if (saving.current || reading.current || !library || pending || approval.read()) return;
    if (action.action === "approve" && notification && notification.text.length > APPROVAL_MESSAGE_LIMIT) {
      setError("Select fewer assets so the Manager can receive every version in one message. No approvals were saved.");
      return;
    }
    const controller = new AbortController();
    saving.current = controller;
    setBusy(true); setNotice(""); setError("");
    const token = JSON.stringify([action, library.version]);
    if (retry.current?.token !== token) retry.current = { token,
      command: { ...action, clientRef: crypto.randomUUID(), expectedVersion: library.version } };
    const decision = action.action === "approve" && notification ? {
      message: notification, attempted: false,
      approval: { selections: action.selections, expectedVersion: library.version },
    } : undefined;
    // A confirmed approval belongs to this project even if its view closes mid-save.
    if (decision) approval.write({ ...decision, saving: true });
    try {
      const result = await client.decide(retry.current.command, controller.signal);
      if (controller.signal.aborted || saving.current !== controller) return;
      retry.current = undefined;
      setLibrary(result);
      const label = action.action === "approve" ? "Approval saved." : action.action === "feedback" ? "Feedback saved." :
        action.action === "restore" ? "Restored as a new draft." : action.action === "style" ? "Project style saved." :
        action.action === "reject" ? "Draft rejected." : "Version saved for review.";
      if (decision) {
        if (!confirmed(result, decision.approval)) {
          approval.write();
          setError(changedApproval);
          return;
        }
        if (await notifyApproval(decision)) setNotice(label + " Sent to the Manager in Chat.");
      } else if (notification) {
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
      if (controller.signal.aborted || saving.current !== controller) return;
      if (decision) {
        // A lost POST receipt does not establish failure. Re-read once without sending
        // Chat or changing the retry token. A failed read leaves Refresh available.
        try {
          const current = await client.list(controller.signal);
          if (controller.signal.aborted || saving.current !== controller) return;
          setLibrary(current);
          if (confirmed(current, decision.approval)) { retry.current = undefined; return current; }
          approval.write();
        } catch {
          if (!controller.signal.aborted) setError("Could not verify approval. Refresh Assets to check the saved versions.");
          return;
        }
      }
      setError(message(reason));
    } finally {
      if (decision && approval.read()?.saving && approval.read()?.approval === decision.approval) approval.write(decision);
      if (saving.current === controller) { saving.current = undefined; setBusy(false); }
    }
  };
  const open = (next?: Target) => { setTarget(next); setError(""); setNotice(""); };
  const subject = library && resolve(library, target);
  const approvalReady = useMemo(() => !!library && !!pending?.approval && confirmed(library, pending.approval),
    [library, pending?.approval]);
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
    {pending?.saving && <p role="status" className="ar-notice">Verifying and saving the selected versions…</p>}
    {pending?.sending && <p role="status" className="ar-notice">Approval saved. Notifying the Manager…</p>}
    {pending?.approval && !pending.sending && !busy && !approvalReady && !error &&
      <p className="ar-warning" role="alert">Refresh Assets to verify the saved versions before notifying the Manager.</p>}
    {pending && !pending.sending && (!pending.approval || approvalReady) && <div className="ar-warning ar-row" role="alert">
      {pending.approval && <strong>Approval saved for {pending.approval.selections.length} {pending.approval.selections.length === 1 ? "asset" : "assets"}.</strong>}
      {pending.message.storyboard && <strong>{pending.message.storyboard.label}</strong>}
      {pending.attempted ? "Manager notification unconfirmed. Check Chat before retrying."
        : pending.message.storyboard ? "Only the summary is saved. Send the edits when Project Chat is ready."
        : pending.approval && !canNotify ? "Message not sent. Open Project Chat, then return to Assets when the Manager is available."
        : "Message not sent. Send it when Project Chat is ready or keep the saved decision only."}
      <button type="button" disabled={!canNotify || !commands.sendMessage || busy}
        onClick={() => pending.approval ? void retryApproval(pending) : void send(pending.message)}>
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
        : <AssetLibrary phaseFilter={{ work, value: phaseId, change: setPhaseId }}
          feedback={text => send({ text })} library={library} client={client} open={open} inspect={open} save={save}
          request={brief => send({ text: "Create the requested assets for review in Design. Use the saved project style in review_assets where relevant. Return the assets and editable sources in Task Output. Wait for my review before using them in implementation.\n\n" + brief })} />}
    </fieldset>
  </section>;
}
