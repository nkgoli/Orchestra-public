/** Deterministic input isolation and delivery contracts, without machine-speed thresholds. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import type { MessageEntry } from "../../core/chat-activity.js";
import type { AgentMention } from "../../core/human-chat-command.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { FactoryWorkspaceChat } from "../FactoryWorkspaceChat.js";
import * as timestamps from "../committed-instant.js";
import type { WorkspaceAgent } from "../FactoryWorkspaceShared.js";
import { useHumanChatComposer } from "../use-human-chat-composer.js";

type ComposerInput = Parameters<typeof useHumanChatComposer>[0];
const manager: WorkspaceAgent = { id: "typing-manager", name: "Maya", role: "Project Manager", color: "#7ea8ee" };
const worker: WorkspaceAgent = { id: "typing-worker-exact-id", name: "Sparrow", role: "Software Engineer", color: "#7ea8ee" };
const consultants = [worker];
const EMPTY: readonly never[] = [];
const noop = () => undefined;
const NOW = "2026-10-31T12:00:00.000Z";

/** A nested getter survives the chat projection's shallow copies and measures actual message rendering. */
function savedMessage(index: number, readAuthor: () => void = noop): MessageEntry {
  return {
    kind: "message", eventId: `typing-event-${index}`, channelId: "typing-channel", committedAt: NOW,
    reconcilesProvisionalIds: [], messageId: `typing-message-${index}`,
    author: { kind: "human", get displayName() { readAuthor(); return "You"; } },
    body: `Saved conversation message ${index}.`,
  };
}

/** Drive React's real input event path, preserving the browser's caret and composition metadata. */
function inputText(input: HTMLTextAreaElement, value: string, composing = false): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
  input.setSelectionRange(value.length, value.length);
  input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: composing ? "insertCompositionText" : "insertText", isComposing: composing }));
}

function press(input: HTMLTextAreaElement, key: string, options: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, ...options });
  input.dispatchEvent(event);
  return event;
}

/** Keep the hook at workspace level, as production does, rather than testing only an already-isolated textarea. */
function fixture(initialEntries: readonly MessageEntry[], nativeSizing = false) {
  let container: HTMLDivElement;
  let root: Root;
  let composer: ReturnType<typeof useHumanChatComposer>;
  let workspaceRenders = 0;
  const sendMessage = vi.fn<ComposerInput["commands"]["sendMessage"]>().mockResolvedValue(true);
  const clear = vi.fn();
  const commands = { sendMessage } as ComposerInput["commands"];
  const attachments = { pending: EMPTY, uploading: false, clear } as unknown as ComposerInput["chatAttachments"];
  const viewCommands = { promote: vi.fn() };

  function WorkspaceLike({ entries, context }: { readonly entries: readonly MessageEntry[]; readonly context?: Partial<ComposerInput> }) {
    workspaceRenders++;
    composer = useHumanChatComposer({ projectId: "typing-project", commands, chatAttachments: attachments,
      canSend: true, projectSuspended: false, managerCommunicable: true, ...context });
    return <FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={manager} manager={manager} consultants={consultants}
      canSend visibleEntries={entries} teamConversations={EMPTY} visibleProvisional={EMPTY} showProvisional={false}
      commands={viewCommands} onShowProvisional={noop} onSelectManager={noop} onOpenOutput={noop} {...composer.composerProps} />;
  }

  const render = async (entries: readonly MessageEntry[] = initialEntries, context?: Partial<ComposerInput>) => {
    await act(async () => { root.render(<WorkspaceLike entries={entries} context={context} />); await vi.dynamicImportSettled(); });
  };
  return {
    hooks: {
      before: [async () => {
        vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        vi.stubGlobal("CSS", { supports: (property: string, value: string) =>
          nativeSizing && property === "field-sizing" && value === "content" });
        container = document.createElement("div"); document.body.append(container); root = createRoot(container);
        await render();
      }],
      after: [() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); }],
    },
    render, sendMessage, clear,
    queueTranscript: (entries: readonly MessageEntry[]) => root.render(<WorkspaceLike entries={entries} />),
    input: () => container.querySelector<HTMLTextAreaElement>("#manager-message")!,
    composer: () => composer,
    text: () => container.textContent,
    selectedMention: () => container.querySelector<HTMLElement>(".agent-mention-composer mark"),
    workspaceRenders: () => workspaceRenders,
    resetWorkspaceRenders: () => { workspaceRenders = 0; },
  };
}

/** Called by the existing workspace-chat scenario, keeping its normal fixture and requirement reporting. */
export async function verifyChatInputResponsivenessContract(): Promise<void> {
  let transcriptReads = 0;
  const entries = Array.from({ length: 200 }, (_, index) => savedMessage(index, () => { transcriptReads++; }));
  const performance = fixture(entries, true);
  await assertUICase("NFR-PERF-001/UI-169: 32 real composer edits do not rerender the workspace or 200 unchanged messages", async () => {
    const input = performance.input();
    const measure = vi.fn(() => 66);
    Object.defineProperty(input, "scrollHeight", { configurable: true, get: measure });
    expect(transcriptReads, "the getter observes the initially rendered transcript").toBeGreaterThan(0);
    transcriptReads = 0; performance.resetWorkspaceRenders();
    await act(async () => { inputText(input, "Ready "); });
    const suffix = "abcdefghijklmnopqrstuvwxyz012345";
    for (const character of suffix) {
      await act(async () => { inputText(input, input.value + character); });
      expect(performance.input()).toBe(input);
    }
    expect(input.value).toBe(`Ready ${suffix}`);
    expect(performance.composer().draft).toBe(`Ready ${suffix}`);
    expect({ workspaceRenders: performance.workspaceRenders(), transcriptReads }).toEqual({ workspaceRenders: 0, transcriptReads: 0 });
    expect(performance.sendMessage).not.toHaveBeenCalled();
    expect(measure).not.toHaveBeenCalled();
    expect(input.style.height).toBe("");
    const formatted = vi.spyOn(timestamps, "formatCommittedInstant");
    try {
      const changedAt = "2026-11-01T12:30:00.000Z";
      const refreshed = entries.map((entry, index) => ({ ...entry, ...(index === 19 ? { committedAt: changedAt } : {}) }));
      await performance.render(refreshed);
      expect(formatted).toHaveBeenCalledExactlyOnceWith(changedAt);
    } finally {
      formatted.mockRestore();
    }
  }, performance.hooks);

  const streaming = fixture(entries, true);
  await assertUICase("NFR-PERF-001/UI-169: concurrent live transcript refreshes preserve typing, focus and the caret", () => {
    const input = streaming.input();
    input.focus();
    const measure = process.env["ORCHESTRA_MEASURE_CHAT"] === "1";
    const samples = measure ? 60 : 8;
    const edits: number[] = [], updates: number[] = [];
    let transcript = entries;
    let value = "";
    // jsdom has no paint pipeline. Measure input dispatch through React's DOM commit, including
    // a new 200-message snapshot in every other edit. No wall-clock threshold gates a test.
    for (let index = 0; index < samples + 2; index++) {
      const next = [...transcript.slice(1), savedMessage(200 + index)];
      for (const refreshed of [false, true]) {
        value += refreshed ? "b" : "a";
        const before = globalThis.performance.now();
        act(() => {
          if (refreshed) streaming.queueTranscript(next);
          inputText(input, value);
        });
        if (index >= 2) (refreshed ? updates : edits).push(globalThis.performance.now() - before);
        expect(streaming.input()).toBe(input);
        expect(document.activeElement).toBe(input);
        expect(input.selectionStart).toBe(value.length);
        expect(streaming.composer().draft).toBe(value);
      }
      transcript = next;
      expect(streaming.text()).toContain(`Saved conversation message ${200 + index}.`);
    }
    expect(streaming.sendMessage).not.toHaveBeenCalled();
    if (measure) {
      const summary = (times: number[]) => {
        const sorted = times.toSorted((a, b) => a - b);
        const percentile = (p: number) => Number(sorted[Math.ceil(sorted.length * p) - 1]!.toFixed(2));
        return { p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
      };
      console.info("Chat input to React commit (jsdom, ms)", { samples, entries: entries.length,
        typing: summary(edits), typingWithRefresh: summary(updates) });
    }
  }, streaming.hooks, 15_000);

  const legacy = fixture([]);
  await assertUICase("UI-169: older WebViews can still grow, scroll and shrink a multiline draft", async () => {
    const input = legacy.input();
    const measure = vi.fn().mockReturnValueOnce(225).mockReturnValueOnce(44);
    Object.defineProperty(input, "scrollHeight", { configurable: true, get: measure });
    await act(async () => { inputText(input, "One line\n".repeat(10)); });
    expect(input.style.height).toBe("160px");
    await act(async () => { inputText(input, "One line"); });
    expect(input.style.height).toBe("44px");
    expect(legacy.sendMessage).not.toHaveBeenCalled();
  }, legacy.hooks);

  const longDraft = fixture([], true);
  await assertUICase("UI-169/PM-134: only selected mentions add highlights and they follow an already scrolled draft", async () => {
    const input = longDraft.input();
    const prefix = "Check the layout after wrapping. ".repeat(70);
    input.focus();
    await act(async () => { inputText(input, prefix + "@Spa"); });
    const layer = () => input.parentElement?.querySelector<HTMLElement>(".agent-mention-composer__overlay");
    expect(layer()).toBeNull();
    input.scrollTop = 224;
    await act(async () => { press(input, "Tab"); });
    expect(longDraft.input()).toBe(input);
    expect(input.value).toBe(prefix + "@Sparrow ");
    expect(input.selectionStart).toBe(input.value.length);
    expect(layer()?.scrollTop).toBe(224);
    input.scrollTop = 45;
    await act(async () => { input.dispatchEvent(new Event("scroll")); });
    expect(layer()?.scrollTop).toBe(45);
    input.setSelectionRange(prefix.length, prefix.length);
    await act(async () => { press(input, "Delete"); });
    expect(layer()).toBeNull();
    expect(input.selectionStart).toBe(prefix.length);
    expect(document.activeElement).toBe(input);
    expect(longDraft.sendMessage).not.toHaveBeenCalled();
  }, longDraft.hooks);

  const delivery = fixture([savedMessage(1)]);
  await assertUICase("UI-169/NFR-REL-001: IME Enter does not send; latest text and mention identity survive a failed send and live projection refresh", async () => {
    const input = delivery.input();
    await act(async () => { inputText(input, "Check @Spar"); });
    await act(async () => { press(input, "Enter"); });
    expect(input.value).toBe("Check @Sparrow ");
    expect(delivery.selectedMention()?.dataset.agentId).toBe(worker.id);
    expect(delivery.sendMessage).not.toHaveBeenCalled();

    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      inputText(input, `${input.value}修正`, true);
    });
    let composingEnter: KeyboardEvent;
    await act(async () => { composingEnter = press(input, "Enter", { isComposing: true }); });
    expect(composingEnter!.defaultPrevented).toBe(false);
    expect(delivery.sendMessage).not.toHaveBeenCalled();
    await act(async () => { input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "修正" })); });
    let newline: KeyboardEvent;
    await act(async () => { newline = press(input, "Enter", { shiftKey: true }); });
    expect(newline!.defaultPrevented).toBe(false);
    expect(delivery.sendMessage).not.toHaveBeenCalled();

    const text = "Check @Sparrow 修正\nwith the latest detail";
    await act(async () => { inputText(input, text); });
    const mentions: readonly AgentMention[] = [{ agentId: worker.id, label: worker.name, start: 6, end: 14 }];
    delivery.sendMessage.mockResolvedValueOnce(false);
    await act(async () => { press(input, "Enter"); });
    expect(delivery.sendMessage).toHaveBeenCalledExactlyOnceWith(text, [], { mentions });
    expect(input.value).toBe(text);
    expect(delivery.composer().draft).toBe(text);
    expect(delivery.clear).not.toHaveBeenCalled();

    input.focus(); input.setSelectionRange(3, 8);
    await delivery.render([savedMessage(1), { ...savedMessage(2), body: "New live project progress." }]);
    expect(delivery.text()).toContain("New live project progress.");
    expect(delivery.input()).toBe(input);
    expect(input.value).toBe(text);
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([3, 8]);
    expect(delivery.selectedMention()?.dataset.agentId).toBe(worker.id);
    await act(async () => { press(input, "Enter"); });
    expect(delivery.sendMessage).toHaveBeenLastCalledWith(text, [], { mentions });
    expect(delivery.sendMessage).toHaveBeenCalledTimes(2);
    expect(input.value).toBe("");
    expect(delivery.composer().draft).toBe("");
    expect(delivery.clear).toHaveBeenCalledOnce();
  }, delivery.hooks);

  const pending = fixture([savedMessage(1)]);
  await assertUICase("UI-106/120: a late send cannot clear a replaced draft or send through an old project scope", async () => {
    let accept!: (value: boolean) => void;
    const accepted = new Promise<boolean>((resolve) => { accept = resolve; });
    pending.sendMessage.mockReturnValueOnce(accepted);
    await act(async () => { inputText(pending.input(), "The first request"); });
    const oldSubmit = pending.composer().composerProps.onSubmit;
    await act(async () => { oldSubmit(); });
    expect(pending.sendMessage).toHaveBeenCalledExactlyOnceWith("The first request");
    // Plan/Design can fill a draft without requiring the workspace to render it.
    await act(async () => { pending.composer().setDraft("The next request"); });
    expect(pending.input().value).toBe("The next request");
    await pending.render(undefined, { projectId: "another-project" });
    await act(async () => { accept(true); });
    expect(pending.input().value).toBe("The next request");
    expect(pending.composer().draft).toBe("The next request");
    expect(pending.clear).not.toHaveBeenCalled();
    await act(async () => { oldSubmit(); });
    expect(pending.sendMessage).toHaveBeenCalledTimes(1);
    await pending.render(undefined, { canSend: false });
    await act(async () => { pending.composer().composerProps.onSubmit(); });
    expect(pending.sendMessage).toHaveBeenCalledTimes(1);
  }, pending.hooks);
}
