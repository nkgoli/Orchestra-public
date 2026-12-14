/** Public inputs to the workspace. These types carry existing command and view ports without loading their implementations. */
import type { AutonomousCodingAgentReadinessPort } from "../core/coding-agent-readiness.js";
import type { OutputFileClientPort } from "../core/workspace-tabs.js";
import type { WorkspacePresentationSnapshot } from "./workspace-presentation.js";
import type { HumanChatDraftSource } from "./human-chat-draft.js";
import type { OutgoingChatMessage } from "./outgoing-chat-message.js";
import type { DeliveryPreviewClientPort } from "../core/delivery-preview.js";
import type {
  BrowserTabWebviewPort,
  DeliveryPreviewWebviewPort,
  DesignViewWebviewPort,
  DiagnosticsPort,
  KeychainPort,
  ConnectionBootstrap,
} from "../shell/ports.js";
import type { ProjectWorkspaceFilesPort } from "../core/project-workspace-files.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import type { RemoteWorkerClientPort } from "../client/remote-workers.js";

export interface AgentTeamWorkspaceProps {
  readonly openingDraft?: HumanChatDraftSource;
  readonly outgoingMessages?: readonly OutgoingChatMessage[];
  readonly projection: ProjectCockpitProjection;
  readonly commands: ProjectCockpitCommands;
  readonly projectSuspended?: boolean;
  readonly projectControlsUnavailable?: boolean;
  readonly imagePreviewsDisabled?: boolean;
  readonly projectResuming?: boolean;
  readonly onResumeProject?: (projectId?: string) => void;
  readonly recentsOpen?: boolean;
  readonly onRecentsOpenChange?: (open: boolean) => void;
  readonly autonomousReadiness?: AutonomousCodingAgentReadinessPort;
  readonly diagnostics?: DiagnosticsPort;
  readonly deliveryPreview?: {
    readonly client: DeliveryPreviewClientPort;
    readonly webview: DeliveryPreviewWebviewPort;
    readonly diagnostics?: DiagnosticsPort;
  };
  readonly outputFiles?: OutputFileClientPort;
  readonly workspaceFiles?: ProjectWorkspaceFilesPort;
  readonly browserTabs?: BrowserTabWebviewPort;
  /** ADR-404: the desktop shell's isolated design view, where Design mode shows HTML designs. */
  readonly designView?: DesignViewWebviewPort;
  readonly remoteWorkers?: RemoteWorkerClientPort;
  readonly providerAccountBootstrap?: ConnectionBootstrap;
  readonly keychain?: KeychainPort;
  readonly mcpBrowser?: import("../shell/ports.js").ShellPorts["mcpBrowser"];
  readonly runtimeDependencies?: import("../shell/ports.js").RuntimeDependenciesPort;
  readonly initialPresentation?: WorkspacePresentationSnapshot;
  readonly onPresentationChange?: (snapshot: WorkspacePresentationSnapshot) => void;
  readonly onAppSettingsVisibilityChange?: (visible: boolean) => void;
}
