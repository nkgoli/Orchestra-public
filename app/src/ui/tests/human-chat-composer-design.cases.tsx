/**
 * Checks ADR-360 step 2 in the message box: a message names the design in view after the human's edits are saved, the human can
 * leave it out, a refused save keeps the message back, and a reply to a Task names no design. Run by the workspace chat scenario
 * with the message box's other cases (P10TEST-01).
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import type { DesignInView, MessageDesignFocus } from "../../core/project-designs.js";
import { useHumanChatComposer } from "../use-human-chat-composer.js";
import { assertUICase } from "../../tests/scenario-case.js";

type ComposerInput = Parameters<typeof useHumanChatComposer>[0];
let container: HTMLDivElement;
let root: Root;
let composer: ReturnType<typeof useHumanChatComposer>;

/** Runs the hook as the workspace does, keeping its latest result for the case. */
function Harness(props: ComposerInput) {
  composer = useHumanChatComposer(props);
  return null;
}

const fixtures = {
  before: [() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }],
  after: [() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); }],
};

/** Runs the message box's design case. */
export async function verifyComposerDesignContract(): Promise<void> {
  await assertUICase("ADR-360/UI-175: a message names the design in view after saving the human's edits; the human can leave it out, and a refused save keeps the message back", async () => {
    const sendMessage = vi.fn().mockResolvedValue(true);
    const focus: MessageDesignFocus = { name: "emberfall", revision: 4, screenId: "title", blockId: "play" };
    const prepare = vi.fn<DesignInView["prepare"]>().mockResolvedValue({ focus });
    const design: DesignInView = { key: "emberfall:title", label: "Emberfall screens › Title screen › Button play", prepare };
    let props: ComposerInput = { projectId: "project-1", commands: { sendMessage } as unknown as ComposerInput["commands"],
      chatAttachments: { pending: [], uploading: false, clear: vi.fn() } as unknown as ComposerInput["chatAttachments"],
      canSend: true, projectSuspended: false, managerCommunicable: true, design };
    const render = async (extra: Partial<ComposerInput> = {}) => {
      props = { ...props, ...extra };
      await act(async () => { root.render(<Harness {...props} />); });
    };
    const type = async (text: string) => { await act(async () => { composer.composerProps.onDraftChange(text); }); };
    const send = async () => {
      await act(async () => { composer.composerProps.onSubmit(); });
      await act(async () => { await Promise.resolve(); });
    };
    const toggle = async () => { await act(async () => { composer.composerProps.designInView!.onToggle(); }); };

    await render();
    expect(composer.composerProps.designInView).toMatchObject({ label: design.label, included: true });
    await type("Make the play button bigger");
    await send();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenLastCalledWith("Make the play button bigger", [], { design: focus });
    expect(composer.draft).toBe("");

    // Left out, the next message is plain and nothing is saved; the message after it names the design again.
    await toggle();
    expect(composer.composerProps.designInView!.included).toBe(false);
    await type("Thanks");
    await send();
    expect([sendMessage.mock.lastCall, prepare.mock.calls.length, composer.composerProps.designInView!.included]).toEqual([["Thanks"], 1, true]);
    // Left out on one screen, another screen comes back included.
    await toggle();
    const hud: DesignInView = { key: "emberfall:hud", label: "Emberfall screens › In-game HUD", prepare };
    await render({ design: hud });
    expect(composer.composerProps.designInView).toMatchObject({ label: hud.label, included: true });

    // A refused save keeps the draft, says why and sends nothing; so does a save that fails outright.
    const sent = sendMessage.mock.calls.length;
    prepare.mockResolvedValueOnce({ refused: "Your design edits were not saved, so the Agent can't see them yet. Title screen: the heading game-name needs its text." });
    await type("Use the accent color");
    await send();
    expect([sendMessage.mock.calls.length, composer.draft, composer.composerProps.composerFailure]).toEqual([sent, "Use the accent color",
      "Your design edits were not saved, so the Agent can't see them yet. Title screen: the heading game-name needs its text."]);
    prepare.mockRejectedValueOnce(new Error("offline"));
    await send();
    expect([sendMessage.mock.calls.length, composer.composerProps.composerFailure]).toEqual([sent, "Your design edits could not be saved. Try again."]);

    // Steering the Agent's running turn keeps the design beside the steer.
    await render({ activeAgentAttempt: { agentId: "lead", agentAttemptId: "attempt-1", version: 1 } });
    await send();
    expect(sendMessage).toHaveBeenLastCalledWith("Use the accent color", [],
      { design: focus, agentInput: { mode: "steer", agentId: "lead", agentAttemptId: "attempt-1", expectedVersion: 1 } });

    // Images stay local until the user sends the message. Exclusion is respected, failed uploads
    // never send the message without its image, and a retry reuses exactly the admitted attachment.
    const frame = new File(["flattened"], "preview-review.png", { type: "image/png" });
    const clearFrame = vi.fn();
    const uploadAttachment = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue({ attachmentId: "frame-id" });
    const preview = { key: "review", label: "Visible Preview", privateImage: true as const, prepare: async () => ({ frame, sent: clearFrame }) };
    await render({ design: preview, activeAgentAttempt: undefined, commands: { sendMessage, uploadAttachment },
      chatAttachments: { ...props.chatAttachments, canIncludeFrame: () => true } });
    await type("Don't attach");
    expect(uploadAttachment).not.toHaveBeenCalled();
    await toggle();
    await send();
    expect(uploadAttachment).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenLastCalledWith("Don't attach");
    expect(composer.composerProps.designInView?.included).toBe(false);
    await toggle();
    await type("Check this");
    await send();
    expect(uploadAttachment).toHaveBeenCalledWith(frame);
    expect(composer.draft).toBe("Check this");
    expect(sendMessage).toHaveBeenLastCalledWith("Don't attach");
    sendMessage.mockResolvedValueOnce(false);
    await send();
    expect(clearFrame).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenLastCalledWith("Check this", ["frame-id"]);
    await send();
    expect(uploadAttachment).toHaveBeenCalledTimes(2);
    expect(clearFrame).toHaveBeenCalledOnce();
    expect(composer.draft).toBe("");

    // A reply to a Task goes to its subagent, so the message box offers no design.
    await act(async () => { composer.replyToTask({ agentId: "worker", workItemId: "task-1", messageId: "message-1", title: "Build the title screen" }); });
    expect(composer.composerProps.designInView).toBeUndefined();
    await act(async () => { composer.replyToTask(undefined); });
    expect(composer.composerProps.designInView).toMatchObject({ included: true });
    // Outside Design mode there is nothing to offer.
    await render({ design: undefined });
    expect(composer.composerProps.designInView).toBeUndefined();
  }, fixtures);
}
