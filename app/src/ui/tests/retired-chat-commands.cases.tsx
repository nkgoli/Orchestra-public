/** ADR-427: retired slash shortcuts are literal chat and never create direct work or read a separate status. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import { useHumanChatComposer } from "../use-human-chat-composer.js";
import { createHumanChatDraft, needsFullComposer } from "../human-chat-draft.js";
import { useChatAttachments } from "../use-chat-attachments.js";
import { assertUICase } from "../../tests/scenario-case.js";

type ComposerInput = Parameters<typeof useHumanChatComposer>[0];

/** Exercise the real composer hook with a recording message port. */
export async function verifyRetiredChatCommandsContract(): Promise<void> {
  await assertUICase("ADR-427/UI-120/168: retired shortcuts send literal text, preserve mentions and steering, and never author direct work", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    const sendMessage = vi.fn().mockResolvedValue(true), load = vi.fn(), submit = vi.fn();
    let composer!: ReturnType<typeof useHumanChatComposer>;
    let props: ComposerInput = { projectId: "project-1", commands: { sendMessage, humanProjectCommands: { load, submit } },
      chatAttachments: { pending: [], uploading: false, clear: vi.fn() } as unknown as ComposerInput["chatAttachments"],
      canSend: true, projectSuspended: false, managerCommunicable: true };
    function Harness() { composer = useHumanChatComposer(props); return null; }
    const render = async (extra: Partial<ComposerInput> = {}) => { props = { ...props, ...extra }; await act(async () => root.render(<Harness />)); };
    const send = async () => { await act(async () => { composer.composerProps.onSubmit(); }); };
    try {
      await render();
      for (const text of ["/question Why?", "/task Build this", "/research Compare tools", "/btw Is it ready?", "/status", "/followup Continue", "/chatroom Discuss", "/BTW", "/"]) {
        await act(async () => composer.composerProps.onDraftChange(text));
        await send();
        expect(sendMessage).toHaveBeenLastCalledWith(text);
        expect(composer.draft).toBe("");
      }
      const text = "/task ask @Eng1 later";
      const mentions = [{ agentId: "eng-1", label: "Eng1", start: 10, end: 15 }];
      await act(async () => composer.composerProps.onDraftChange(text, mentions));
      await send();
      expect(sendMessage).toHaveBeenLastCalledWith(text, [], { mentions });
      const beforeTeamChange = sendMessage.mock.calls.length;
      await act(async () => composer.composerProps.onDraftChange(text, mentions));
      await render({ consultants: [{ id: "replacement", name: "Eng1" }] });
      await send();
      expect(sendMessage).toHaveBeenCalledTimes(beforeTeamChange);
      expect(composer.draft).toBe(text);
      expect(composer.composerProps.composerFailure).toContain("reselect");
      await render({ consultants: [{ id: "eng-1", name: "Eng1" }] });
      await send();
      expect(sendMessage).toHaveBeenCalledTimes(beforeTeamChange + 1);
      await render({ activeAgentAttempt: { agentId: "agent-1", agentAttemptId: "attempt-1", version: 1 } });
      await act(async () => composer.composerProps.onDraftChange("/btw literal steer"));
      await send();
      expect(sendMessage).toHaveBeenLastCalledWith("/btw literal steer", [],
        { agentInput: { mode: "steer", agentId: "agent-1", agentAttemptId: "attempt-1", expectedVersion: 1 } });
      const sent = sendMessage.mock.calls.length;
      await render({ managerCommunicable: false });
      await act(async () => composer.composerProps.onDraftChange("/status"));
      await send();
      expect(sendMessage).toHaveBeenCalledTimes(sent);
      expect(composer.draft).toBe("/status");
      expect(load).not.toHaveBeenCalled(); expect(submit).not.toHaveBeenCalled();

      // A routed draft must never be sent as plain text while its project reopens.
      const source = createHumanChatDraft();
      const target = { agentId: "eng-1", messageId: "msg-1", workItemId: "task-1", title: "Repair import" };
      const upload = vi.fn(async () => ({ attachmentId: "a1", versionId: "v1", detectedMediaType: "text/plain",
        safeName: "note.txt", byteLength: 4, contentDigest: `sha256:${"a".repeat(64)}` }));
      let files!: ReturnType<typeof useChatAttachments>;
      function RoutedDraft({ limit }: { limit: number }) {
        files = useChatAttachments(source, upload, 10, limit);
        composer = useHumanChatComposer({ ...props, openingDraft: source, chatAttachments: files, managerCommunicable: true });
        return null;
      }
      await act(async () => root.render(<RoutedDraft key="first" limit={10} />));
      await act(async () => files.uploadFiles([new File(["note"], "note.txt")]));
      await act(async () => { composer.composerProps.onDraftChange("Review this"); composer.replyToTask(target); });
      await act(async () => root.render(<RoutedDraft key="reopened" limit={3} />));
      expect(composer.draft).toBe("Review this");
      expect(composer.composerProps.replyTo).toEqual(target);
      expect(needsFullComposer(source)).toBe(true);
      expect(files.invalid).toBe(true);
      await send();
      expect(load).not.toHaveBeenCalled();
      await act(async () => composer.replyToTask(undefined));
      await send();
      expect(sendMessage).toHaveBeenCalledTimes(sent);
      await act(async () => root.render(<RoutedDraft key="restored" limit={10} />));
      await act(async () => composer.replyToTask(target));
      await send();
      expect(load).not.toHaveBeenCalled();
      await act(async () => composer.replyToTask(undefined));
      await send();
      expect(sendMessage).toHaveBeenLastCalledWith("Review this", ["a1"], expect.objectContaining({ agentInput: expect.any(Object) }));
      expect(upload).toHaveBeenCalledTimes(1);
      expect(needsFullComposer(source)).toBe(false);
    } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
  }, { before: [], after: [] });
}
