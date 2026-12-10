/** Coalesces committed human commands and records their outcome before activating resulting work. Authorship and current-project checks precede dispatch. */
import type { ChannelMessage, RegisteredProject } from "../domain/index.js";
import type { HumanChatCommandService } from "./human-chat-command-service.js";
import type { ManagerAttentionService } from "./manager-attention-service.js";

type Dispatch = Parameters<HumanChatCommandService["dispatch"]>[0];
type Result = Awaited<ReturnType<HumanChatCommandService["dispatch"]>>;

/** Owns command coalescing, exact human provenance and receipt-before-activation. */
export class HumanCommandOwner {
  readonly #runs = new Map<string, Promise<void>>();
  /** Receives explicit command, authority, receipt and activation operations from the project lifecycle owner. */
  constructor(private readonly dependencies: {
    readonly tenantId: string;
    readonly subjectId: string;
    readonly active: (project: RegisteredProject) => boolean;
    readonly commands: Pick<HumanChatCommandService, "dispatch"> | undefined;
    readonly attention: Pick<ManagerAttentionService, "recentCommandReceipts">;
    readonly validateQuestion: (project: RegisteredProject, message: ChannelMessage) => Promise<unknown>;
    readonly prepareFollowup: (project: RegisteredProject, message: ChannelMessage) => Promise<unknown>;
    readonly repository: (project: RegisteredProject) => Promise<Dispatch["repository"]>;
    readonly authority: (project: RegisteredProject, sourceId: string) => Dispatch["authority"];
    readonly receipt: (project: RegisteredProject, sourceId: string, workItemId: string, status: "committed" | "rejected", reasonCode?: string) => Promise<unknown>;
    readonly activateWork: (project: RegisteredProject, sourceId: string, activation: NonNullable<Result["work"]>["activations"][number]) => void;
    readonly activateConsultation: (project: RegisteredProject, activation: Result["consultations"][number]) => void;
    readonly reason: (error: unknown) => string;
  }) {}

  /** Joins concurrent delivery of the same project message and removes only its own completed run. */
  dispatch(project: RegisteredProject, message: ChannelMessage): Promise<void> {
    const key = JSON.stringify([project.id, message.messageId]);
    const active = this.#runs.get(key);
    if (active !== undefined) return active;
    const run = this.#dispatch(project, message);
    this.#runs.set(key, run);
    void run.finally(() => { if (this.#runs.get(key) === run) this.#runs.delete(key); }).catch(() => undefined);
    return run;
  }
  /** Reports whether the project has an in-flight human command. */
  busy(projectId: string): boolean { return [...this.#runs.keys()].some(key => JSON.parse(key)[0] === projectId); }
  /** Exposes current command promises for lifecycle draining. */
  pending(): readonly Promise<void>[] { return [...this.#runs.values()]; }

  /** Checks human provenance and existing receipts, prepares exact context, then commits success before triggering work or consultation activation. */
  async #dispatch(project: RegisteredProject, message: ChannelMessage): Promise<void> {
    const d = this.dependencies;
    if (message.authorKind !== "human" || message.authorId !== d.subjectId || message.humanCommand === undefined || !d.active(project)) return;
    const receipts = await d.attention.recentCommandReceipts({ tenantId: d.tenantId, projectId: project.id });
    if (receipts.some(receipt => receipt.sourceId === message.messageId && receipt.clientRef === "human-command")) return;
    try {
      if (d.commands === undefined || project.team.manager === undefined) throw new Error("HUMAN_COMMAND_EXECUTOR_UNAVAILABLE");
      await d.validateQuestion(project, message);
      if (message.humanCommand.kind === "followup") await d.prepareFollowup(project, message);
      const repository = await d.repository(project);
      const result = await d.commands.dispatch({ message, managerId: project.team.manager.id, projectRevision: project.revision,
        authority: d.authority(project, message.messageId),
        attachments: new Map((message.attachments ?? []).map(attachment => [attachment.attachmentId, attachment])),
        ...(repository === undefined ? {} : { repository }),
      });
      /** Record the command outcome before dispatching its returned activations. */
      await d.receipt(project, message.messageId, result.work?.taskIds?.[0] ?? result.consultations[0]?.consultationId ?? message.messageId, "committed");
      for (const activation of result.work?.activations ?? []) d.activateWork(project, message.messageId, activation);
      for (const activation of result.consultations) d.activateConsultation(project, activation);
    } catch (error) {
      await d.receipt(project, message.messageId, message.messageId, "rejected", d.reason(error));
    }
  }
}
