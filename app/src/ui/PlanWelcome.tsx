/**
 * Show the project starters until the first message to the Agent. A starter opens the mind map and leaves its
 * request in the composer for the user to edit and send.
 *
 * ADR-491: while the Agent has no model, the welcome asks for one first (ConnectAgentWelcome).
 */
import { useState } from "react";
import type { ProjectPlanEditOp } from "../core/project-plan.js";
import type { HumanChatDraftSource } from "./human-chat-draft.js";

interface PlanStarter {
  readonly id: "game" | "app" | "research";
  readonly label: string;
  /** The first words left in the message box; the human finishes the sentence. */
  readonly prompt: string;
}

/** The human's plan edit behind Map this code: the Existing code playbook, with the goal in their words. */
export const MAP_CODE_EDIT: readonly ProjectPlanEditOp[] = [{ op: "applyPlaybook", playbookId: "existing-code" },
  { op: "setGoal", goal: "Map this code as it is into architecture and flow diagrams, then plan its first change." }];

const STARTERS: readonly PlanStarter[] = [
  { id: "game", label: "Plan and execute a game", prompt: "Mind map a game idea with a " },
  { id: "app", label: "Plan and execute an app", prompt: "Mind map an app idea for " },
  { id: "research", label: "Plan and execute research", prompt: "Mind map a research question about " },
];

/** ADR-491: the welcome's first step while the Agent has no model; Connect opens the same dialog as Team setup. */
export function ConnectAgentWelcome({ agentName, onConnect }: {
  readonly agentName: string;
  readonly onConnect: () => void;
}) {
  return (
    <section className="factory-chat__welcome-card" aria-labelledby="factory-chat-connect-title">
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
        <header>
          <h2 id="factory-chat-welcome-title">What would you like to change?</h2>
          {!docked && <button type="button" className="factory-chat__welcome-open" onClick={onOpenPlan}>Open Plan mode</button>}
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
      <header>
        <h2 id="factory-chat-welcome-title">Start with a mind map</h2>
        {!docked && onGuidedStart !== undefined && <button type="button" className="factory-chat__welcome-open" onClick={onGuidedStart}>Step by step</button>}
        {!docked && <button type="button" className="factory-chat__welcome-open" onClick={onStart}>Open the mind map</button>}
      </header>
      <p>{docked ? "Pick one, then finish the sentence in the message box and send it."
        : "Map your idea with the Agent, design its screens, then plan and build it phase by phase."}</p>
      <div className="factory-chat__welcome-starters">
        {STARTERS.map((starter) => (
          // Its first words show on hover, and serve as its description.
          <button key={starter.id} type="button" className="factory-chat__welcome-starter" title={`${starter.prompt.trimEnd()} …`}
            onClick={() => choose(starter)}>
            {starter.label}
          </button>
        ))}
      </div>
    </section>
  );
}
