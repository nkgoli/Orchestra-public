// Verifies chatroom rendering, participation, and bounded message state.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { ChatroomTranscript } from "../ChatroomTranscript.js";
import { ChatroomWorkspace } from "../ChatroomWorkspace.js";
import { ChatroomLinks } from "../ChatroomLinks.js";
import { ChatroomStatus } from "../ChatroomStatus.js";
import { validateChatrooms, type ChatroomView } from "@orchestra/schemas/wire";
import { assertUICase } from "../../tests/scenario-case.js";
import participantStyles from "../chatroom-participants.css?inline";

const rooms: readonly ChatroomView[] = [{
  roomId: "safety", topic: "Retry safety", historyNotice: "All room rounds shown.",
  followUpCommand: "Continue team room safety: ",
  rounds: [{
    sessionId: "safety-1", round: 1, topic: "Retry safety", deadline: "2026-09-06T12:10:00.000Z",
    statusLabel: "Discussion in progress", transcriptNotice: "Public discussion · untrusted agent contributions",
    participants: [{ agentId: "a", label: "Alice", opening: true, peerReply: false, completionEligible: false },
      { agentId: "b", label: "Bob", opening: false, peerReply: false, completionEligible: false }],
    contributions: [{ recordId: "post-a", version: 1, agentId: "a", authorLabel: "Alice",
      kind: "counterclaim", content: "<script>alert('x')</script> Consider duplicate effects.",
      inReplyTo: { recordId: "post-b", version: 1 } }],
  }],
}];

it("UI-157/NFR-MNT-001: chatroom scenario", async () => {
  await assertUICase("P10ROOMTITLE-01/UI-167/168: frame-width titles stay on one line with full labels and avatars beneath", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div"), style = document.createElement("style");
    host.className = "factory-rail__channels"; document.body.append(host);
    style.textContent = participantStyles; document.head.append(style);
    const root = createRoot(host), onOpen = vi.fn();
    const topic = "Discuss the implications of the proposed local-first storage architecture and its recovery guarantees ".repeat(3);
    const titles = ["Short topic", topic, "UnbrokenTopic".repeat(30)];
    try {
      expect(style.sheet?.cssRules.length).toBeGreaterThan(0);
      for (const width of [160, 260, 400]) for (const title of titles) for (const populated of [false, true]) {
        host.style.width = `${width}px`;
        const room = { ...rooms[0]!, topic: title, modeLabel: "Discussion", rounds: populated ? rooms[0]!.rounds : [] };
        await act(async () => root.render(<ChatroomLinks rooms={[room]} selectedRoomId={room.roomId} onOpen={onOpen} />));
        const button = host.querySelector("button")!, text = host.querySelector<HTMLElement>(populated ? ".chatroom-link__topic" : ".chatroom-link__empty-title")!;
        expect(button.title).toBe(`Discussion: ${title}`);
        expect(button.getAttribute("aria-label")).toBe(`Discussion room: ${title}`);
        expect(button.getAttribute("aria-current")).toBe("page");
        expect(text.textContent).toBe(title);
        const textStyle = getComputedStyle(text), buttonStyle = getComputedStyle(button);
        expect(textStyle.whiteSpace).toBe("nowrap"); expect(textStyle.textOverflow).toBe("ellipsis");
        expect(textStyle.overflow).toBe("hidden"); expect(textStyle.minWidth).toBe("0px");
        expect(buttonStyle.display).toBe("grid"); expect(buttonStyle.gridTemplateColumns).toBe("minmax(0, 1fr)");
        expect(buttonStyle.minWidth).toBe("0px"); expect(buttonStyle.paddingBlock).toBe("8px");
        expect(host.querySelector(".chatroom-participants") !== null).toBe(populated);
        if (populated) {
          expect(button.querySelector(".chatroom-link__topic")?.nextElementSibling?.className).toBe("chatroom-participants");
          expect(host.querySelector(".chatroom-participants__description")?.textContent).toBe("Participants in the latest round: Alice, Bob");
        } else expect(host.querySelector(".chatroom-link__empty svg")).not.toBeNull();
        expect(onOpen).not.toHaveBeenCalled();
      }

      act(() => host.querySelector<HTMLButtonElement>("button")!.click());
      expect(onOpen).toHaveBeenCalledExactlyOnceWith("safety");
    } finally { act(() => root.unmount()); host.remove(); style.remove(); vi.unstubAllGlobals(); }
  }, { before: [], after: [] });

  await assertUICase("UI-167/168: latest-round faces fit the room width with exact overflow and inert accessible navigation", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host), onOpen = vi.fn(), disconnect = vi.fn();
    let width = 128;
    const observers: (() => void)[] = [];
    vi.stubGlobal("ResizeObserver", class {

      /** function Object() { [native code] } */ constructor(callback: () => void) { observers.push(callback); }
      observe = vi.fn(); disconnect = disconnect;
    });
    const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { width: this.classList.contains("chatroom-participants") ? width : 0 } as DOMRect;
    });
    const labels = ["Alice", "Bob", "Carol", "Daria", "Eli", "Unknown member"];
    const participants = labels.map((label, index) => ({ agentId: `party-${index}`, label,
      opening: false, peerReply: false, completionEligible: false }));
    const agents = participants.slice(0, 5).map(({ agentId, label }) => ({ id: agentId, name: label,
      role: "Software Engineer", color: "#f1b45f", characterId: "noodle-ninja" }));
    const manager = { id: "manager", name: "Manager", role: "Project Manager", color: "#f49a91", characterId: "mischief-manager" };
    const room: ChatroomView = { ...rooms[0]!, rounds: [rooms[0]!.rounds[0]!,
      { ...rooms[0]!.rounds[0]!, sessionId: "safety-2", round: 2, participants }] };

    const render = async (value = room) => act(async () => root.render(
      <ChatroomLinks rooms={[value]} agents={[manager, ...agents]} selectedRoomId={value.roomId} onOpen={onOpen} />));

    const ids = () => [...host.querySelectorAll<HTMLElement>("[data-participant-id]")].map((node) => node.dataset.participantId);

    const overflow = () => host.querySelector(".chatroom-participants__overflow");
    let mounted = true;
    try {
      await render();
      expect(ids()).toEqual(participants.map(({ agentId }) => agentId));
      expect(host.querySelectorAll('[data-character="noodle-ninja"]')).toHaveLength(5);
      expect(host.querySelector('[data-participant-id="party-5"] svg')).not.toBeNull();
      expect(host.querySelector('[data-participant-id="party-5"] img')).toBeNull();
      expect(overflow()).toBeNull();
      expect(host.querySelector('[data-participant-id="manager"], [data-participant-id="a"]')).toBeNull();
      const button = host.querySelector("button")!;
      expect(button.getAttribute("aria-label")).toBe("Chatroom room: Retry safety");
      expect(button.getAttribute("aria-current")).toBe("page");
      expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe(`Participants in the latest round: ${labels.join(", ")}`);
      expect(button.querySelector("button, a, [tabindex]")).toBeNull();

      act(() => host.querySelector<HTMLElement>("[data-participant-id]")!.click());
      expect(onOpen).toHaveBeenCalledExactlyOnceWith("safety");
      for (const [nextWidth, shown, hidden] of [[108, 4, 2], [68, 2, 4], [28, 0, 6], [0, 0, 6], [127, 4, 2], [128, 6, 0], [168, 6, 0]]) {
        width = nextWidth!;

        act(() => observers.forEach((notify) => notify()));
        expect(ids()).toHaveLength(shown!);
        expect(overflow()?.textContent ?? "").toBe(hidden === 0 ? "" : `+${hidden}`);
        if (hidden! > 0) expect(overflow()?.getAttribute("title")).toBe(`${hidden} more: ${labels.slice(shown).join(", ")}`);
      }
      expect(onOpen).toHaveBeenCalledOnce();
      await render({ ...room, rounds: [{ ...room.rounds[1]!, participants: [
        { ...participants[0]!, agentId: "manager", label: "Manager" }, participants[1]!,
      ] }] });
      expect(ids()).toEqual(["manager", "party-1"]);
      expect(host.querySelector('[data-participant-id="manager"] [data-character="mischief-manager"]')).not.toBeNull();
      expect(host.querySelector("nav")?.className).toBe("factory-rail__task-threads");
      await render({ ...room, roomId: "replacement", rounds: [] });
      expect(ids()).toEqual([]);
      expect(host.querySelector("button")?.hasAttribute("aria-describedby")).toBe(false);
      expect(host.querySelector(".chatroom-link__empty svg")).not.toBeNull();
      expect(disconnect).toHaveBeenCalledOnce();
      await render();

      act(() => root.unmount()); mounted = false;
      expect(disconnect).toHaveBeenCalledTimes(2);
      measure.mockClear();

      act(() => observers.forEach((notify) => notify()));
      expect(measure).not.toHaveBeenCalled();
    } finally {
      if (mounted) act(() => root.unmount());
      host.remove(); measure.mockRestore(); vi.unstubAllGlobals();
    }
  }, { before: [], after: [] });

  await assertUICase("UI-131/167/168: transient room status disappears only for typed terminal rounds and leaves history intact", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host), onOpen = vi.fn();
    type Round = ChatroomView["rounds"][number];

    const room = (round: Partial<Round>): ChatroomView => ({ ...rooms[0]!, rounds: [{ ...rooms[0]!.rounds[0]!, ...round }] });

    const render = async (current: readonly ChatroomView[], visible = true) => act(async () => root.render(<>
      <ChatroomLinks rooms={current} onOpen={onOpen} />
      <ChatroomStatus rooms={current} visible={visible} onOpen={onOpen} />
    </>));

    const status = () => host.querySelector(".chatroom-status");
    try {
      await render([room({ state: "active" })]);
      expect(status()?.querySelector(".team-activity-status__item--working")).not.toBeNull();
      expect(status()?.querySelector('[role="status"]')?.textContent).toBe("Discussion in progress · Retry safety");

      act(() => status()!.querySelector("button")!.click());
      expect(onOpen).toHaveBeenCalledExactlyOnceWith("safety");
      for (const state of ["awaitingAcceptance", "needsDecision"] as const) {
        await render([room({ state, statusLabel: state === "needsDecision" ? "Time bound reached · awaiting manager decision" : "Awaiting manager acceptance" })]);
        expect(status()).not.toBeNull();
        expect(status()?.querySelector(".team-activity-status__item--working")).toBeNull();
      }
      // Content, eligibility and an old deadline cannot declare completion or active work.
      await render([room({ statusLabel: "Tasks accepted · an untyped legacy label",
        participants: rooms[0]!.rounds[0]!.participants.map((party) => ({ ...party, completionEligible: true })) })]);
      expect(status()).not.toBeNull();
      expect(status()?.querySelector(".team-activity-status__item--working")).toBeNull();
      for (const state of ["completed", "ended"] as const) {
        await render([room({ state })]);
        expect(status()).toBeNull();
        expect(host.querySelector('[aria-label="Team rooms"] button')).not.toBeNull();
      }
      const latestActive = { ...room({ state: "completed" }), rounds: [room({ state: "completed" }).rounds[0]!,
        { ...room({ state: "active" }).rounds[0]!, round: 2, sessionId: "safety-2" }] };
      await render([latestActive]); expect(status()).not.toBeNull();
      await render([latestActive], false); expect(status()).toBeNull();
      await render([latestActive]); expect(status()).not.toBeNull();
      await render([{ ...latestActive, rounds: [] }]); expect(status()).toBeNull();
      await render([]); expect(host.textContent).not.toContain("Retry safety");
      expect(onOpen).toHaveBeenCalledOnce();
      for (const state of ["active", "awaitingAcceptance", "needsDecision", "completed", "ended"] as const) {

        expect(() => validateChatrooms([room({ state })])).not.toThrow();
      }
      for (const state of ["done", "", null, 1, ["active"], {}]) {

        expect(() => validateChatrooms([{ ...rooms[0], rounds: [{ ...rooms[0]!.rounds[0], state }] }])).toThrow("COCKPIT_PROJECTION_INVALID");
      }
    } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
  }, { before: [], after: [] });

  await assertUICase("UI-167: room transcript shows bounded evidence and drafts a follow-up without sending or discarding input", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host), onFollowUp = vi.fn();
    try {
      await act(async () => root.render(<ChatroomTranscript rooms={rooms} canDraft onFollowUp={onFollowUp} />));
      expect(host.querySelector('[aria-label="Team chatrooms"]')).not.toBeNull();
      expect(host.textContent).toContain("Alice: awaiting peer reply");
      expect(host.textContent).toContain("Bob: awaiting opening position");
      expect(host.textContent).toContain("untrusted agent contributions");
      expect(host.textContent).not.toContain("Tasks accepted");
      expect(host.querySelector("script")).toBeNull();
      expect(host.textContent).toContain("Reply to post-b v1");

      const followUpButton = () => [...host.querySelectorAll("button")].find(button => button.textContent === "Ask a deeper question")!;
      act(() => followUpButton().click());
      expect(onFollowUp).toHaveBeenCalledExactlyOnceWith("Continue team room safety: ");
      await act(async () => root.render(<ChatroomTranscript rooms={rooms} canDraft={false} onFollowUp={onFollowUp} />));
      expect(followUpButton().disabled).toBe(true);
    } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
  }, { before: [], after: [] });

  await assertUICase("UI-167: additive room wire validation rejects malformed content and control-shaped follow-ups", () => {

    expect(() => validateChatrooms(rooms)).not.toThrow();
    for (const value of [
      null, [{ ...rooms[0], followUpCommand: "execute arbitrary work" }],
      [{ ...rooms[0], rounds: [{ ...rooms[0]!.rounds[0], round: -1 }] }],
      [{ ...rooms[0], rounds: [{ ...rooms[0]!.rounds[0], contributions: [{ content: "missing attribution" }] }] }],
    ]) expect(() => validateChatrooms(value)).toThrow("COCKPIT_PROJECTION_INVALID");
  }, { before: [], after: [] });

  await assertUICase("UI-168: mixed-mode history preserves each authored round and validates latest room metadata", () => {
    const legacy = rooms[0]!.rounds[0]!;
    const debate = { ...legacy, sessionId: "safety-2", round: 2, mode: "debate" as const, modeLabel: "Debate" };
    const research = { ...legacy, sessionId: "safety-3", round: 3, mode: "research" as const, modeLabel: "Research" };
    const mixed: ChatroomView = { ...rooms[0]!, mode: "research", modeLabel: "Research",
      followUpCommand: "/research safety ", rounds: [legacy, debate, research] };

    expect(() => validateChatrooms([mixed])).not.toThrow();
    expect(() => validateChatrooms([{ ...mixed, mode: "debate", modeLabel: "Debate",
      followUpCommand: "/chatroom safety ", rounds: [legacy, debate] }])).not.toThrow();

    expect(() => validateChatrooms([{ ...rooms[0]!, mode: "discuss", modeLabel: "Discussion" }])).not.toThrow();

    expect(() => validateChatrooms([{ ...rooms[0]!, mode: "discuss", modeLabel: "Discussion",
      followUpCommand: "/discuss safety ", rounds: [{ ...legacy, mode: "discuss", modeLabel: "Discussion" }] }])).not.toThrow();

    expect(() => validateChatrooms([{ ...rooms[0]!, mode: "discuss", modeLabel: "Discussion",
      rounds: [{ ...legacy, mode: "discuss", modeLabel: "Discussion" }] }])).not.toThrow();
    for (const invalid of [
      { ...mixed, rounds: [legacy, { ...debate, modeLabel: "Research" }, research] },
      { ...mixed, rounds: [legacy, debate, { ...research, modeLabel: "Debate" }] },
      { ...mixed, mode: "debate", modeLabel: "Debate", followUpCommand: "/debate safety " },
      { ...mixed, mode: undefined, modeLabel: undefined, followUpCommand: "/chatroom safety " },
      { ...mixed, rounds: [legacy, debate, { ...research, mode: undefined, modeLabel: undefined }] },
    ]) expect(() => validateChatrooms([invalid])).toThrow("COCKPIT_PROJECTION_INVALID");
  }, { before: [], after: [] });

  await assertUICase("UI-168: modes render exact limits, inert sources and synthesis; controls only draft human requests", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host), onDraft = vi.fn(), onBack = vi.fn();
    const room: ChatroomView = { ...rooms[0]!, mode: "research", modeLabel: "Research", followUpCommand: "/research safety ",
      rounds: [{ ...rooms[0]!.rounds[0]!, mode: "research", modeLabel: "Research", maxContributionsPerParticipant: 3,
        participants: [{ agentId: "a", label: "Alice", opening: true, peerReply: false, completionEligible: false,
          contributionCount: 1, contributionLimit: 3, brief: "Investigate retry idempotency" }],
        contributions: [{ recordId: "finding", version: 1, agentId: "a", authorLabel: "Alice", sequence: 1,
          kind: "finding", content: "Use explicit operation keys.", sources: [{ title: "Untrusted reference", ref: "javascript:alert(1)" }] }],
        summary: { recordId: "summary", version: 1, authorLabel: "Alice", content: "Bound retries by durable identity.",
          citedContributions: [{ recordId: "finding", version: 1 }] } }],
    };
    try {

      expect(() => validateChatrooms([room])).not.toThrow();
      await act(async () => root.render(<ChatroomWorkspace room={room} canDraft onDraft={onDraft} onBack={onBack} />));
      expect(document.activeElement).toBe(host.querySelector("h1"));
      expect(host.textContent).toContain("1 / 3 contributions");
      expect(host.textContent).toContain("Investigate retry idempotency");
      expect(host.textContent).toContain("Agent-authored synthesis");
      expect(host.textContent).toContain("Cites: finding v1");
      expect(host.textContent).toContain("Sources · unverified references");
      expect(host.querySelector("a, iframe, script, img")).toBeNull();

      const button = (text: string) => [...host.querySelectorAll("button")].find((item) => item.textContent === text)!;

      act(() => button("Ask a deeper question").click());
      expect(onDraft).toHaveBeenLastCalledWith("/research safety ");

      act(() => button("Draft stop request").click());
      expect(onDraft).toHaveBeenLastCalledWith(expect.stringContaining("Please stop chatroom safety."));
      expect(host.textContent).toContain("does not cancel running work");
      await act(async () => root.render(<ChatroomWorkspace room={room} canDraft={false} onDraft={onDraft} onBack={onBack} />));
      expect(button("Draft stop request").disabled).toBe(true);
      expect(button("Ask a deeper question").disabled).toBe(true);
      await act(async () => root.render(<ChatroomWorkspace room={undefined} canDraft={false} onDraft={onDraft} onBack={onBack} />));
      expect(host.textContent).toContain("Room unavailable");
      expect(host.textContent).not.toContain("retry idempotency");

      act(() => button("Project Chat").click()); expect(onBack).toHaveBeenCalledOnce();
      await act(async () => root.render(<ChatroomLinks rooms={[room]} selectedRoomId="safety" onOpen={onDraft} />));
      expect(host.querySelector('[aria-current="page"]')?.getAttribute("aria-label")).toBe("Research room: Retry safety");

      act(() => host.querySelector("button")!.click()); expect(onDraft).toHaveBeenLastCalledWith("safety");
      for (const invalid of [
        { ...room, mode: "execute" }, { ...room, modeLabel: "Done" }, { ...room, followUpCommand: "/debate safety " },
        { ...room, rounds: [{ ...room.rounds[0], maxContributionsPerParticipant: 9 }] },
        { ...room, rounds: [{ ...room.rounds[0], summary: { content: "no attribution" } }] },
        { ...room, rounds: [{ ...room.rounds[0], participants: [{ ...room.rounds[0]!.participants[0], contributionCount: 4 }] }] },
        { ...room, rounds: [{ ...room.rounds[0], contributions: [{ ...room.rounds[0]!.contributions[0], sources: [{ title: "x", ref: "x".repeat(2049) }] }] }] },
      ]) expect(() => validateChatrooms([invalid])).toThrow("COCKPIT_PROJECTION_INVALID");
    } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
  }, { before: [], after: [] });

}, 120_000);
