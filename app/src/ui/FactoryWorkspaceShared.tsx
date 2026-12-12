/** Share workspace presentation types, icons and agent identity cards without owning runtime or task state. */

import type { PromotionKind } from "../core/chat-activity.js";
import type { AutonomousCodingAgentReadiness } from "../core/coding-agent-readiness.js";
import type { ProviderAccountProjection } from "../core/provider-account.js";
import type {
  CodingAgentRuntimeKind,
  WorkspaceAgentBilling,
  WorkspaceAgentBinding,
  WorkspaceAgentReasoningEffort,
  WorkspaceAgentSpeed,
} from "../core/project-registry.js";
import type { DefinitionDiff } from "../core/project-definition.js";
import { agentCharacterFor } from "./agent-character-catalog.js";

export type FactoryIconName =
  | "activity"
  | "arrowLeft"
  | "arrowRight"
  | "bot"
  | "brain"
  | "chevronDown"
  | "check"
  | "clock"
  | "code"
  | "copy"
  | "export"
  | "file"
  | "folder"
  | "globe"
  | "hash"
  | "image"
  | "import"
  | "messages"
  | "memory"
  | "mindmap"
  | "minus"
  | "monitor"
  | "panelLeft"
  | "panelRight"
  | "palette"
  | "pencil"
  | "phone"
  | "plus"
  | "preview"
  | "play"
  | "refresh"
  | "send"
  | "search"
  | "settings"
  | "trash"
  | "user"
  | "users"
  | "x";

/** Render a fixed decorative SVG glyph; surrounding controls provide accessible labels. */
export function FactoryIcon({
  name,
  size = 16,
}: {
  readonly name: FactoryIconName;
  readonly size?: number;
}) {
  const paths: Record<FactoryIconName, React.ReactNode> = {
    activity: <path d="M3 12h3l2-7 4 14 2-7h7" />,
    arrowLeft: (
      <>
        <path d="M19 12H5" />
        <path d="m11 18-6-6 6-6" />
      </>
    ),
    monitor: (
      <>
        <rect x="2" y="3" width="20" height="14" rx="2" />
        <path d="M8 21h8" />
        <path d="M12 17v4" />
      </>
    ),
    arrowRight: (
      <>
        <path d="M5 12h14" />
        <path d="m13 6 6 6-6 6" />
      </>
    ),
    bot: (
      <>
        <rect x="4" y="7" width="16" height="13" rx="3" />
        <path d="M12 3v4M8 12h.01M16 12h.01M8 16h8" />
      </>
    ),
    // Plan mode: two hemispheres, their folds drawn in from the outside.
    brain: (
      <>
        <path d="M11.4 4.7C11.4 3.6 10.5 2.9 9.4 3C8.3 3.1 7.5 3.9 7.4 4.9C5.7 4.8 4.4 6.2 4.6 7.9C3.3 8.6 2.8 10.4 3.5 11.7C2.7 12.9 2.9 14.6 4.1 15.5C4.1 17.3 5.6 18.7 7.4 18.5C8.1 19.9 9.8 20.6 11.4 19.8Z" />
        <path d="M12.6 4.7C12.6 3.6 13.5 2.9 14.6 3C15.7 3.1 16.5 3.9 16.6 4.9C18.3 4.8 19.6 6.2 19.4 7.9C20.7 8.6 21.2 10.4 20.5 11.7C21.3 12.9 21.1 14.6 19.9 15.5C19.9 17.3 18.4 18.7 16.6 18.5C15.9 19.9 14.2 20.6 12.6 19.8Z" />
        <path d="M7.4 4.9c.2 1.2 1 2 2.1 2.2M4.6 7.9c.6.9 1.6 1.4 2.7 1.3M3.5 11.7c.9.6 2 .8 3 .4M4.1 15.5c1 .3 2 .1 2.8-.6M16.6 4.9c-.2 1.2-1 2-2.1 2.2M19.4 7.9c-.6.9-1.6 1.4-2.7 1.3M20.5 11.7c-.9.6-2 .8-3 .4M19.9 15.5c-1 .3-2 .1-2.8-.6" />
      </>
    ),
    chevronDown: <path d="m7 10 5 5 5-5" />,
    check: <path d="m5 12 4 4L19 6" />,
    // P10UXFIX-01: Recents, told apart from Work's folder in the docked rail.
    clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
    copy: <><rect x="8" y="8" width="13" height="13" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" /></>,
    code: (
      <>
        <path d="m8 9-4 3 4 3M16 9l4 3-4 3M14 5l-4 14" />
      </>
    ),
    export: (
      <>
        <path d="M12 15V3M7 8l5-5 5 5" />
        <path d="M5 14v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5" />
      </>
    ),
    file: (
      <>
        <path d="M6 2h8l4 4v16H6z" />
        <path d="M14 2v5h5M9 13h6M9 17h6" />
      </>
    ),
    folder: (
      <path d="M3 6.5A2.5 2.5 0 0 1 5.5 4H9l2 2h7.5A2.5 2.5 0 0 1 21 8.5v8A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5z" />
    ),
    globe: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
      </>
    ),
    hash: (
      <>
        <path d="M10 3 8 21M16 3l-2 18M4 9h17M3 15h17" />
      </>
    ),
    image: (
      <>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <circle cx="8.5" cy="9" r="1.5" />
        <path d="m5 18 4.5-4.5 3 3 2.5-2.5 4 4" />
      </>
    ),
    import: (
      <>
        <path d="M12 3v12M7 10l5 5 5-5" />
        <path d="M5 14v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5" />
      </>
    ),
    messages: (
      <>
        <path d="M21 15a4 4 0 0 1-4 4H8l-5 3V8a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z" />
        <path d="M8 10h8M8 14h5" />
      </>
    ),
    memory: (
      <>
        <ellipse cx="12" cy="5" rx="8" ry="3" />
        <path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0" />
      </>
    ),
    minus: <path d="M5 12h14" />,
    panelLeft: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></>,
    panelRight: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /></>,
    // ADR-405 the flow's Mind map step: a central idea branching to four others, as the diagram glyph draws a mind map.
    mindmap: (
      <>
        <rect x="7.8" y="9.6" width="8.4" height="4.8" rx="2.4" />
        <path d="M16.2 12c1.8 0 2.1-5.4 4.2-5.4M16.2 12c1.8 0 2.1 5.4 4.2 5.4M7.8 12C6 12 5.7 6.6 3.6 6.6M7.8 12C6 12 5.7 17.4 3.6 17.4" />
        <circle cx="21" cy="6.6" r="1.1" fill="currentColor" stroke="none" /><circle cx="21" cy="17.4" r="1.1" fill="currentColor" stroke="none" />
        <circle cx="3" cy="6.6" r="1.1" fill="currentColor" stroke="none" /><circle cx="3" cy="17.4" r="1.1" fill="currentColor" stroke="none" />
      </>
    ),
    // ADR-360 Design mode: a painter's palette with four wells of color.
    palette: (
      <>
        <path d="M12 3a9 9 0 0 0 0 18c1.1 0 1.8-.8 1.8-1.8 0-.5-.2-.9-.5-1.2-.3-.3-.5-.7-.5-1.2 0-1 .8-1.8 1.8-1.8H16a5 5 0 0 0 5-5c0-3.9-4-7-9-7Z" />
        <path d="M7.5 10.5h.01M10.5 7h.01M14.5 7h.01M17 10.5h.01" />
      </>
    ),
    pencil: (
      <>
        <path d="m4 20 4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10z" />
        <path d="m14 7 3 3" />
      </>
    ),
    plus: <path d="M12 5v14M5 12h14" />,
    preview: (
      <>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="M3 8h18" />
        <path d="m10 11 5 3-5 3z" />
      </>
    ),
    play: <path d="m8 5 11 7-11 7z" />,
    refresh: (
      <>
        <path d="M20 7v5h-5" />
        <path d="M19 12a7 7 0 1 0-2 5" />
      </>
    ),
    send: (
      <>
        <path d="m22 2-7 20-4-9-9-4z" />
        <path d="M22 2 11 13" />
      </>
    ),
    search: (
      <>
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-4-4" />
      </>
    ),
    phone: (
      <>
        <rect x="7" y="2.5" width="10" height="19" rx="2.2" />
        <path d="M11 18.5h2" />
      </>
    ),
    settings: (
      <>
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1A1.7 1.7 0 0 0 9 4.6 1.7 1.7 0 0 0 10 3V2.8h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1Z" />
      </>
    ),
    trash: (
      <>
        <path d="M4 7h16M9 7V4h6v3M7 7l1 14h8l1-14M10 11v6M14 11v6" />
      </>
    ),
    user: (
      <>
        <circle cx="12" cy="8" r="4" />
        <path d="M4 21a8 8 0 0 1 16 0" />
      </>
    ),
    users: (
      <>
        <circle cx="9" cy="8" r="3" />
        <circle cx="17" cy="9" r="2.5" />
        <path d="M3 20a6 6 0 0 1 12 0M14 15a5 5 0 0 1 7 4.5" />
      </>
    ),
    x: <path d="m6 6 12 12M18 6 6 18" />,
  };
  return (
    <svg
      className="factory-icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}

export type WorkspaceAgent = WorkspaceAgentBinding;

export interface RuntimeLaunchPreferences {
  readonly configuredModel?: string;
  readonly configuredReasoningEffort?: WorkspaceAgentReasoningEffort;
  readonly configuredSpeed?: WorkspaceAgentSpeed;
  readonly experimentalContextManagement?: boolean;
  /** Exact human-selected provider profile; absence never asks the service to choose one. */
  readonly providerProfileId?: string;
  /** ADR-496: the account a Claude Code profile bills; absent or `subscription` is Claude Code's own sign-in. */
  readonly billing?: WorkspaceAgentBilling;
}

/** Replace runtime-specific preferences while preserving agent identity and only a compatible existing provider profile. */
export function configureAgentRuntime(
  agent: WorkspaceAgent,
  runtimeKind: CodingAgentRuntimeKind,
  preferences: RuntimeLaunchPreferences,
  executionBackendId?: string,
): WorkspaceAgent {
  const providerProfileId = preferences.providerProfileId ??
    (agent.runtimeKind === runtimeKind ? agent.providerProfileId : undefined);
  return {
    id: agent.id,
    name: agent.name,
    role: agent.role,
    color: agent.color,
    runtimeKind,
    ...(preferences.configuredModel === undefined
      ? {}
      : { configuredModel: preferences.configuredModel }),
    ...(preferences.configuredReasoningEffort === undefined
      ? {}
      : {
          configuredReasoningEffort:
            preferences.configuredReasoningEffort,
        }),
    ...(preferences.configuredSpeed === undefined
      ? {}
      : { configuredSpeed: preferences.configuredSpeed }),
    ...(runtimeKind === "codex-cli" &&
      preferences.experimentalContextManagement !== undefined
      ? { experimentalContextManagement: preferences.experimentalContextManagement }
      : {}),
    ...(executionBackendId === undefined ? {} : { executionBackendId }),
    ...(providerProfileId === undefined ? {} : { providerProfileId }),
    // ADR-496: only a Claude Code profile bills another account; the usual sign-in is saved as no billing at all.
    ...(runtimeKind === "claude-code-cli" && preferences.billing !== undefined && preferences.billing.kind !== "subscription"
      ? { billing: preferences.billing } : {}),
    ...(agent.roleInstructions === undefined ? {} : { roleInstructions: agent.roleInstructions }),
    // ADR-499: a profile keeps the role the human gave it when its runtime changes.
    ...(agent.teamRole === undefined ? {} : { teamRole: agent.teamRole }),
  };
}

export type EditorMode =
  | "addManager"
  | "editManager"
  | "addConsultant"
  | "editConsultant";

export interface AgentEditor {
  readonly mode: EditorMode;
  readonly agentId?: string;
  readonly name: string;
  readonly role: string;
  readonly color: string;
  /** ADR-280/290: optional instructions every subagent from this profile receives. */
  readonly roleInstructions?: string;
  /** ADR-499: the subagent profile's role: Designer or Code reviewer; absent, any work. */
  readonly teamRole?: "designer" | "reviewer";
}

/** ADR-280: the longest profile instructions the service accepts. */
export const MAX_ROLE_INSTRUCTIONS_LENGTH = 2000;

export interface ProjectEditor {
  /** ADR-328: "folder" reports File → Open folder… progress or failure; it has no form. */
  readonly mode: "create" | "import" | "folder";
  readonly name: string;
  readonly definition: string;
  readonly status: string;
  readonly review?: DefinitionDiff;
  readonly pending?: boolean;
  readonly creationProgress?: import("../core/project-creation-progress.js").ProjectCreationProgress | null;
}

export type ChannelSelection =
  | { readonly kind: "command" }
  | { readonly kind: "team" }
  | { readonly kind: "chatroom"; readonly roomId: string }
  | { readonly kind: "workItemThread"; readonly route: string }
  | { readonly kind: "agent"; readonly agentId: string }
  | { readonly kind: "pair"; readonly consultantId: string };

export const PROMOTION_OPTIONS: readonly {
  readonly value: PromotionKind;
  readonly label: string;
}[] = [
  { value: "memoryProposal", label: "Memory proposal" },
  { value: "proposal", label: "Proposal" },
  { value: "claim", label: "Claim" },
  { value: "evidence", label: "Evidence" },
  { value: "objection", label: "Objection" },
  { value: "question", label: "Question" },
  { value: "decision", label: "Decision" },
  { value: "dissent", label: "Dissent" },
  { value: "progress", label: "Progress update" },
  { value: "blocker", label: "Blocker" },
  { value: "split", label: "Split work item" },
  { value: "followUp", label: "Follow-up" },
  { value: "reviewRequest", label: "Review request" },
  { value: "proposedResolution", label: "Proposed resolution" },
];

/** Shorten recognized model identifiers for display, omitting empty, placeholder or oversized values. */
export function runtimeModelLabel(
  configuredModel: string | undefined,
): string | undefined {
  const model = configuredModel?.trim();
  if (
    model === undefined ||
    model.length === 0 ||
    model === "user-configured" ||
    model.length > 128
  ) {
    return undefined;
  }
  const codex = /^gpt-(\d+(?:\.\d+)*)(?:-(.+))?$/iu.exec(model);
  if (codex !== null) {
    return [codex[1], codex[2]?.replaceAll("-", " ")]
      .filter((part): part is string => part !== undefined && part.length > 0)
      .join(" ");
  }
  const claude =
    /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d+))?$/iu.exec(model);
  if (claude !== null) {
    const family = claude[1]!;
    const version =
      claude[3] === undefined ? claude[2] : `${claude[2]}.${claude[3]}`;
    return `${family.slice(0, 1).toUpperCase()}${family.slice(1).toLowerCase()} ${version}`;
  }
  return model;
}

/** Prefer each agent’s explicit model, falling back to an available observation for its exact runtime and backend. */
export function observedAgentModelLabels(
  agents: readonly WorkspaceAgent[],
  observations: readonly AutonomousCodingAgentReadiness[],
  providerAccounts?: ProviderAccountProjection,
): Readonly<Record<string, string>> {
  const endpointModels = providerAccounts?.runtimes?.find(({ runtimeKind }) => runtimeKind === "custom-api")?.models;
  return Object.fromEntries(
    agents.flatMap((agent) => {
      // ADR-415: a user-added endpoint's model is named as the service names it ("model · account"), never by its internal ID.
      if (agent.runtimeKind === "custom-api") {
        const label = endpointModels?.find(({ id }) => id === agent.configuredModel)?.label;
        return label === undefined ? [] : [[agent.id, label]];
      }
      const configuredModel =
        agent.configuredModel ??
        observations.find(
          ({ runtimeKind, executionBackendId, state }) =>
            runtimeKind === agent.runtimeKind &&
            executionBackendId ===
              (agent.executionBackendId ?? "acp-runtime") &&
            state === "available",
        )?.configuredModel;
      const label = runtimeModelLabel(configuredModel);
      return label === undefined ? [] : [[agent.id, label]];
    }),
  );
}

/** Render the selected decorative character asset using the agent’s presentation color. */
export function AgentFace({
  agent,
  size = "regular",
}: {
  readonly agent: WorkspaceAgent;
  readonly size?: "message" | "regular" | "small";
}) {
  const character = agentCharacterFor(agent);
  return (
    <span
      className={`factory-agent-face factory-agent-face--${size}`}
      style={{ "--agent-color": agent.color } as React.CSSProperties}
      data-character={character.id}
      aria-hidden="true"
    >
      <img
        src={character.imageUrl}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
      />
    </span>
  );
}
