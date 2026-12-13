/**
 * Show the project starters until the first message to the Agent. A starter opens the mind map and leaves its
 * request in the composer for the user to edit and send.
 *
 * ADR-491: while the Agent has no model, the welcome asks for one first (ConnectAgentWelcome).
 */
import { useState } from "react";
import type { ProjectPlanEditOp } from "../core/project-plan.js";
import type { HumanChatDraftSource } from "./human-chat-draft.js";

/** A small project sketch for open space in an empty chat. Hidden in a floating conversation. */
function ProjectSketch() {
  return <svg className="project-sketch" width="202" height="86" viewBox="0 0 202 86" fill="none" aria-hidden="true"
    stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <g strokeDasharray="3 5" opacity=".65">
      <path d="M6 68Q27 49 52 58T94 44M108 47Q128 62 147 41T196 43" />
      <path d="M36 19C62 4 75 20 90 41" />
    </g>
    <circle cx="7" cy="67" r="3" fill="var(--o-surface)" /><circle cx="167" cy="68" r="3" />
    <path d="M132 13v10m-5-5h10M65 62v8m-4-4h8M18 26v5m-2.5-2.5h5"/>
    <g transform="rotate(-12 42 38)">
      <rect x="25" y="26" width="34" height="25" rx="5" fill="var(--o-surface)"/>
      <path d="M26 33h32M31 29.5h1m3 0h1M32 44l6-6 4 4 3-3 7 7"/>
    </g>
    <g transform="rotate(10 160 34)">
      <path d="M146 27l14-7 14 7v16l-14 7-14-7z" fill="var(--o-accent-soft)" />
      <path d="M146 27l14 8 14-8m-14 8v15m-7-26 14 7"/>
    </g>
    <path d="M76 44c0-14 11-25 25-25s25 11 25 25-11 25-25 25c-4 0-9-1-12-3l-11 4 3-11c-3-4-5-9-5-15z" fill="currentColor" />
    <path d="M87 41v6m7-12v18m7-26v34m7-23v14m7-12v7" stroke="var(--o-bg)" strokeWidth="3.5"/>
  </svg>;
}

const starterPaths = {
  game: "M7 6h10c2 0 3 2 4 7l1 5q0 3-3 1l-4-4H9l-4 4q-3 2-3-1l1-5c1-5 2-7 4-7ZM6 11h4M8 9v4m7-1h.1M18 10h.1",
  app: "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM3 9h18M9 9v11",
  video: "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM10 8l6 4-6 4z",
  research: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6M7 10h6"
};

interface PlanStarter {
  readonly id: keyof typeof starterPaths;
  readonly label: string;
  /** The first words left in the message box; the human finishes the sentence. */
  readonly prompt: string;
}

/** The human's plan edit behind Map this code: the Existing code playbook, with the goal in their words. */
export const MAP_CODE_EDIT: readonly ProjectPlanEditOp[] = [{ op: "applyPlaybook", playbookId: "existing-code" },
  { op: "setGoal", goal: "Map this code as it is into architecture and flow diagrams, then plan its first change." }];

const STARTERS: readonly PlanStarter[] = [
  { id: "game", label: "Plan a game", prompt: "Mind map a game idea with a " },
  { id: "app", label: "Plan an app", prompt: "Mind map an app idea for " },
  { id: "video", label: "Plan a video", prompt: "Mind map a video about " },
  { id: "research", label: "Plan research", prompt: "Mind map a research question about " },
];

/** ADR-491: the welcome's first step while the Agent has no model; Connect opens the same dialog as Team setup. */
export function ConnectAgentWelcome({ agentName, onConnect }: {
  readonly agentName: string;
  readonly onConnect: () => void;
}) {
  return (
    <section className="factory-chat__welcome-card" aria-labelledby="factory-chat-connect-title">
      <ProjectSketch />
      <header>
        <h2 id="factory-chat-connect-title">Connect your Agent</h2>
      </header>
      <p>It needs a model before it can work. Choose one, then tell it what to build.</p>
      <div className="factory-chat__welcome-starters">
        <button type="button" className="factory-chat__welcome-starter" onClick={onConnect}>Connect {agentName}</button>
      </div>
    </section>
  );
}

export function PlanWelcome({ draft, draftSource, onDraft, onStart, onOpenPlan, onMapCode, onGuidedStart, onRequestChange }: {
  /** Existing code opens directly in chat. Focusing the composer never replaces the user's draft. */
  readonly onRequestChange?: (() => void) | undefined;
  /** The message box's draft: a starter left as it was gives way to another, and the human's own words stay. */
  readonly draft: string;
  readonly draftSource?: HumanChatDraftSource;
  readonly onDraft: (draft: string) => void;
  /** Shows the flow's Mind map step, with the message box beside it (ADR-405). */
  readonly onStart: () => void;
  /** Opens Plan mode from the conversation, for the mapped code's plan; left out in a step's own dock, where the card keeps only the starters. */
  readonly onOpenPlan?: (() => void) | undefined;
  /** ADR-355: offered for a folder opened with code in it and a blank plan; resolves whether the edit was recorded. */
  readonly onMapCode?: ((edit: readonly ProjectPlanEditOp[]) => Promise<boolean>) | undefined;
  /** ADR-492: starts the guided journey, step by step. */
  readonly onGuidedStart?: (() => void) | undefined;
}) {
  const docked = onOpenPlan === undefined;
  const [mapping, setMapping] = useState<"idle" | "sending" | "started" | "failed">("idle");
  if (onRequestChange !== undefined) {
    /** Starts the map once: a recorded start keeps the button off until the plan arrives, and a refusal leaves the card to try again. */
    const map = async (): Promise<void> => {
      if (!onMapCode) return;
      setMapping("sending");
      setMapping(await onMapCode(MAP_CODE_EDIT).catch(() => false) ? "started" : "failed");
    };
    const busy = mapping === "sending" || mapping === "started";
    return (
      <section className="factory-chat__welcome-card" aria-labelledby="factory-chat-welcome-title">
        <ProjectSketch />
        <header>
          <h2 id="factory-chat-welcome-title">What would you like to change?</h2>
        </header>
        <p>Describe a change or ask about the existing code in chat.</p>
        <div className="factory-chat__welcome-starters">
          <button type="button" className="factory-chat__welcome-starter factory-chat__welcome-change"
            onClick={onRequestChange}>Request a change</button>
          {onMapCode !== undefined && <button type="button" className="factory-chat__welcome-starter" disabled={busy} onClick={() => void map()}>
            {busy ? "Starting the map…" : "Map this code"}
          </button>}
          {!docked && onGuidedStart !== undefined &&
            <button type="button" className="factory-chat__welcome-starter" disabled={busy} onClick={onGuidedStart}>Step by step</button>}
        </div>
        {!docked && <button type="button" className="factory-chat__welcome-open" onClick={onOpenPlan}>Open Plan mode</button>}
        {mapping === "failed" && <p role="alert">The map could not be started. Try again.</p>}
      </section>
    );
  }
  const choose = ({ prompt }: PlanStarter): void => {
    const currentDraft = draftSource?.getSnapshot().draft ?? draft;
    if (currentDraft.trim().length === 0 || STARTERS.some((starter) => starter.prompt === currentDraft)) onDraft(prompt);
    onStart();
  };
  return (
    <section className="factory-chat__welcome-card" aria-labelledby="factory-chat-welcome-title">
      <ProjectSketch />
      <header>
        <h2 id="factory-chat-welcome-title">What would you like to make?</h2>
      </header>
      <p>{docked ? "Pick one, then finish the sentence in the message box and send it."
        : "Describe your idea in chat, or choose a starting point for a mind map."}</p>
      <div className="factory-chat__welcome-starters">
        {STARTERS.map((starter) => (
          // Its first words show on hover, and serve as its description.
          <button key={starter.id} type="button" className="factory-chat__welcome-starter" title={`${starter.prompt.trimEnd()} …`}
            onClick={() => choose(starter)}>
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={starterPaths[starter.id]} /></svg>
            {starter.label}
          </button>
        ))}
      </div>
      {!docked && <div className="factory-chat__welcome-links">
        {onGuidedStart !== undefined && <button type="button" className="factory-chat__welcome-open" onClick={onGuidedStart}>Step by step</button>}
        <button type="button" className="factory-chat__welcome-open" onClick={onStart}>Open the mind map</button>
      </div>}
    </section>
  );
}
