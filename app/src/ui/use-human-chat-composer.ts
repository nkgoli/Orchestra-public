/** Route human drafts to project chat or exact-owner Task follow-ups, retaining mutation identity across uncertain continuation responses. */

import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { type AgentMention, type HumanTaskReply, type HumanChatMetadata } from "../core/human-chat-command.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import type { useChatAttachments } from "./use-chat-attachments.js";
import { createHumanChatDraft, type HumanChatDraftSource } from "./human-chat-draft.js";
import { usePreviewInView } from "./point-context.js";

/** Keep draft, mentions and reply targets local while submitting typed human commands against current service context. */
export function useHumanChatComposer({ projectId, commands, chatAttachments, canSend, projectSuspended, managerCommunicable, activeAgentAttempt, openingDraft, consultants,
  design: designInCanvas }: {
  readonly projectId: string;
  readonly openingDraft?: HumanChatDraftSource;
  readonly consultants?: readonly { readonly id: string; readonly name: string }[];
  readonly commands: Pick<ProjectCockpitCommands, "sendMessage" | "humanProjectCommands" | "uploadAttachment">;
  readonly chatAttachments: ReturnType<typeof useChatAttachments>;
  readonly canSend: boolean;
  readonly projectSuspended: boolean;
  readonly managerCommunicable: boolean;
  readonly activeAgentAttempt?: { readonly agentId: string; readonly agentAttemptId: string; readonly version: 1 };
  /** ADR-360 step 2: the design in view in Design mode, which a message to the Agent names unless the human leaves it out. */
  readonly design?: import("../core/project-designs.js").DesignInView | undefined;
}) {
  // ADR-498: with no design in view, the element pointed at in the running app's Preview names the message instead.
  const previewInView = usePreviewInView();
  const design = designInCanvas ?? previewInView;
  const currentReview = useRef(design);
  currentReview.current = design;
  const uploadedFrames = useRef(new WeakMap<File, string>());
  const [draftSource] = useState(() => openingDraft ?? createHumanChatDraft());
  /** Programmatic starters replace the local draft without rerendering the project tree. */
  const setDraft = (value: string) => draftSource.change(value);
  const [composerFailure, setComposerFailure] = useState<string>();
  const { sending, replyTo, designLeftOut } = useSyncExternalStore(draftSource.subscribeDelivery, draftSource.getDelivery);
  const setSending = (value: boolean) => draftSource.patchDelivery({ sending: value });
  const { attempts } = draftSource;
  const mounted = useRef(false);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // The design and screen the human left out of their next message; another screen comes back included.
  const setDesignLeftOut = (key: string | undefined) => draftSource.patchDelivery({ designLeftOut: key });
  const designIncluded = design !== undefined && designLeftOut !== design.key;

  /** Bind a reply target to the current project and clear prior composer feedback. */
  const replyToTask = (target: HumanTaskReply | undefined) => { draftSource.patchDelivery({ replyTo: target }); setComposerFailure(undefined); };
  const busy = useRef(false);
  const current = useRef({ projectId, canSend, projectSuspended, consultants });
  current.current = { projectId, canSend, projectSuspended, consultants };

  /** Validate intent, resolve current follow-up authority and clear only the unchanged draft after accepted delivery. */
  // Called only by the explicit human Send and Stop-and-redirect actions below.
  const submitMessage = async (mode: "steer" | "redirect" = "steer"): Promise<void> => {
    const snapshot = draftSource.getSnapshot();
    const { draft: content, draftMentions } = snapshot;
    const { attachments } = draftSource.getDelivery();
    const attachmentIds = chatAttachments.pending.map(({ attachmentId }) => attachmentId);
    let reviewed: { readonly frame: File; readonly sent: () => void } | undefined;

    /** Guard asynchronous completion against project, draft or reply-target changes made while the request was pending. */
    const sameDraft = () => current.current.projectId === projectId && draftSource.getSnapshot() === snapshot &&
      draftSource.getDelivery().replyTo === replyTo && draftSource.getDelivery().attachments === attachments;
    setComposerFailure(undefined);
    // Slash-prefixed text is ordinary chat. Only Reply carries an existing Task's typed context.
    const message = content;
    const mentions = draftMentions.filter((mention) => message.slice(mention.start, mention.end) === `@${mention.label}`);
    const validMentions = () => replyTo !== undefined || mentions.every(mention => !current.current.consultants ||
      current.current.consultants.some(agent => agent.id === mention.agentId && agent.name === mention.label));
    if (!validMentions()) { setComposerFailure("The team changed. Remove or reselect the outdated mentions."); return; }
    if (chatAttachments.invalid || (replyTo && chatAttachments.pending.length > 0)) return;
    let metadata: HumanChatMetadata = replyTo !== undefined || mentions.length === 0 ? {} : { mentions };
    if (
      !canSend ||
      projectSuspended || (!managerCommunicable && replyTo === undefined) ||
      (message.trim().length === 0 && chatAttachments.pending.length === 0) ||
      sending || busy.current ||
      chatAttachments.uploading
    ) return;
    if (!mounted.current || !sameDraft() || !validMentions() || !current.current.canSend || current.current.projectSuspended) return;
    // ADR-360 step 2: a message about the design in view saves the human's edits first, so the Agent reads what they see.
    if (replyTo === undefined && designIncluded) {
      busy.current = true; setSending(true);
      let prepared: Awaited<ReturnType<NonNullable<typeof design>["prepare"]>>;
      try { prepared = await design!.prepare(); }
      catch { prepared = { refused: "Your design edits could not be saved. Try again." }; }
      finally { busy.current = false; setSending(false); }
      if ("refused" in prepared) { if (sameDraft()) setComposerFailure(prepared.refused); return; }
      if (!mounted.current || !sameDraft() || !validMentions() || !current.current.canSend || current.current.projectSuspended) return;
      // ADR-498: the Preview names the running app's page and the element pointed at instead of a design.
      if ("preview" in prepared) metadata = { ...metadata, preview: prepared.preview };
      if ("focus" in prepared) metadata = { ...metadata, design: prepared.focus };
      if ("frame" in prepared) reviewed = prepared;
    }
    if (replyTo === undefined) {
      // A reviewed frame stays local through capture, annotation and staging. Only Send gets here.
      // Refuse rather than silently dropping the picture on size, count or upload failure.
      if (reviewed !== undefined) {
        const { frame } = reviewed;
        if (currentReview.current !== design || draftSource.getDelivery().designLeftOut === design?.key) return;
        if (!commands.uploadAttachment || !chatAttachments.canIncludeFrame(frame)) {
          setComposerFailure("Check the Preview image size and attachment limit, then retry.");
          return;
        }
        let id = uploadedFrames.current.get(frame);
        if (!id) {
          busy.current = true; setSending(true);
          try { id = (await commands.uploadAttachment(frame))?.attachmentId; }
          catch { id = undefined; }
          finally { busy.current = false; setSending(false); }
          if (id) uploadedFrames.current.set(frame, id);
          if (!mounted.current || !sameDraft() || currentReview.current !== design || !validMentions() ||
              !current.current.canSend || current.current.projectSuspended || draftSource.getDelivery().designLeftOut === design?.key) return;
          if (!id) { setComposerFailure("The Preview image could not be attached. Try sending again."); return; }
        }
        attachmentIds.push(id);
      }
      const fingerprint = JSON.stringify([projectId, message, attachmentIds, metadata]);
      // Retrying an uncertain send keeps the originally addressed attempt and action,
      // even if Stop changed the live projection before the response arrived.
      // Explicit Stop and redirect is a new human command when Send was only steering.
      if (attempts.input?.fingerprint === fingerprint && (mode === "steer" || attempts.input.metadata.agentInput?.mode === mode)) metadata = attempts.input.metadata;
      else {
        if (mode === "redirect" && activeAgentAttempt === undefined) return;
        if (activeAgentAttempt !== undefined) metadata = { ...metadata, agentInput: { mode,
          agentId: activeAgentAttempt.agentId, agentAttemptId: activeAgentAttempt.agentAttemptId,
          expectedVersion: activeAgentAttempt.version } };
        attempts.input = { fingerprint, metadata };
      }
    } else if (mode === "redirect") return;
    busy.current = true; setSending(true);
    try {
      if (replyTo !== undefined) {
        const port = commands.humanProjectCommands;
        if (port === undefined) throw new Error("Task follow-ups are unavailable in this connection.");
        const { agentId, workItemId: selectedId } = replyTo;
        const description = content.trim();
        const fingerprint = JSON.stringify([projectId, agentId, description, selectedId, replyTo?.messageId]);
        if (attempts.pending?.fingerprint !== fingerprint) {
          const context = await port.load(projectId);
          if (!mounted.current || !sameDraft()) return;
          if (context.projectId !== projectId) throw new Error("Reopen the project to check this Task before replying.");
          if (!context.active) throw new Error("Resume the project before sending a follow-up.");
          if (context.followupTargets === undefined) throw new Error("Task follow-ups are unavailable in this connection.");
          const targets = context.followupTargets.find((entry) => entry.agentId === agentId);
          const task = targets?.tasks.find((entry) => entry.workItemId === selectedId);
          if (task === undefined) {
            throw new Error("This Task is no longer available for a reply to its original owner. Review its current state in Work.");
          }
          attempts.pending = { fingerprint, projectRevision: context.projectRevision, idempotencyKey: `human-followup:${crypto.randomUUID()}`,
            replyToMessageId: replyTo.messageId,
            decision: { kind: "conversation", reply: description, consultantResponses: [{ clientRef: "followup", agentId,
              workItemId: task.workItemId, expectedVersion: task.expectedVersion }] },
            ...(task.mode === "continue" ? {} : { question: { kind: task.mode === "reply" ? "followup" : "question", agentIds: [agentId], description,
              taskReference: { workItemId: task.workItemId, expectedVersion: task.expectedVersion,
                sourceMessageId: replyTo.messageId } } }) };
        }
        if (!mounted.current || !sameDraft() || !validMentions() || !current.current.canSend || current.current.projectSuspended) return;
        const attempt = attempts.pending;
        if (attempt.question !== undefined) {
          const sent = await commands.sendMessage(description, chatAttachments.pending.map(({ attachmentId }) => attachmentId), { humanCommand: attempt.question });
          if (!sent) return;
          attempts.pending = undefined;
          if (sameDraft()) {
            setDraft(""); draftSource.patchDelivery({ replyTo: undefined }); chatAttachments.clear();
          }
          return;
        }
        const result = await port.submit(projectId, attempt.projectRevision, attempt.decision, attempt.idempotencyKey,
          ...(attempt.replyToMessageId === undefined ? [] : [attempt.replyToMessageId]));
        attempts.pending = undefined;
        const refused = result.receipts.find((receipt) => receipt.status === "rejected");
        if (refused !== undefined || !result.receipts.some((receipt) => receipt.action === "consultantResponse" && receipt.status === "committed")) {
          throw new Error(`Follow-up was not applied${refused?.reasonCode ? ` (${refused.reasonCode})` : ""}. Review the Task's current state before sending again.`);
        }
        if (sameDraft()) {
          setDraft(""); draftSource.patchDelivery({ replyTo: undefined });
        }
        return;
      }
      const sent = await (Object.keys(metadata).length > 0 ? commands.sendMessage(message, attachmentIds, metadata)
          : attachmentIds.length === 0 ? commands.sendMessage(message) : commands.sendMessage(message, attachmentIds));
      if (sent) {
        attempts.input = undefined;
        if (!design?.privateImage || reviewed) setDesignLeftOut(undefined);
        reviewed?.sent();
      }
      if (sent && sameDraft()) {
        setDraft("");
        chatAttachments.clear();
      }
    } catch (error) {
      if (sameDraft()) setComposerFailure(error instanceof Error ? error.message : "The message could not be sent. Try again.");
    } finally {
      busy.current = false; setSending(false);
    }
  };

  return { get draft() { return draftSource.getSnapshot().draft; }, draftSource, setDraft, sending, replyToTask, composerProps: {
    get draft() { return draftSource.getSnapshot().draft; },
    get draftMentions() { return draftSource.getSnapshot().draftMentions; },
    draftSource,
    composerFailure, sending, replyTo, onCancelReply: () => replyToTask(undefined),
    // ADR-360 step 2: a reply to a Task goes to its subagent, so it names no design.
    designInView: design === undefined || replyTo !== undefined ? undefined : { label: design.label, included: designIncluded, privateImage: design.privateImage,
      onToggle: () => setDesignLeftOut(designIncluded ? design.key : undefined), ...(design.subject === undefined ? {} : { subject: design.subject }) },
    onDraftChange: (value: string, mentions: readonly AgentMention[] = []) => { draftSource.change(value, mentions); setComposerFailure(undefined); },
    onSubmit: () => void submitMessage(),
    onStopAndRedirect: activeAgentAttempt === undefined ? undefined : () => void submitMessage("redirect"),
  } };
}
