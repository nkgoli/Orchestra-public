/** ADR-427: retired slash shortcuts are literal chat and never create direct work or read a separate status. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import { useHumanChatComposer } from "../use-human-chat-composer.js";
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
    } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
  }, { before: [], after: [] });
}
