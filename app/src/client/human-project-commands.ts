/** Send human-authored project decisions through the typed HTTP command surface and validate the returned context and command receipts. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import type {
  HumanFollowupTargets,
  HumanProjectCommandContext,
  HumanProjectCommandResult,
  HumanProjectCommandsPort,
} from "../core/human-project-commands.js";
import { validateLoopbackBase } from "./live-cockpit.js";
import { serviceRequestFailure } from "./service-request-error.js";
import { validateProjectOutputContext } from "../core/project-output.js";

/** Bind human command loading and submission to one authenticated loopback service. */
export class HumanProjectCommandsClient implements HumanProjectCommandsPort {
  private readonly base: URL;

  /** Validate the bootstrap origin and session header before accepting project command requests. */
  constructor(
    private readonly bootstrap: ConnectionBootstrap,
    private readonly request: typeof fetch = (...args) => fetch(...args),
  ) {
    this.base = validateLoopbackBase(bootstrap.serviceBaseUrl);
    if (
      bootstrap.sessionAuthorization.length < 16 ||
      /[\r\n]/u.test(bootstrap.sessionAuthorization)
    )
      throw new Error("COCKPIT_BOOTSTRAP_INVALID");
  }
  /** Validate project identity and follow-up targets, including their uniqueness and whether a default target is supported by a complete inventory. */
  async load(projectId: string): Promise<HumanProjectCommandContext> {
    const value = await this.send(projectId);
    if (
      value.projectId !== projectId ||
      !Number.isSafeInteger(value.projectRevision) ||
      typeof value.active !== "boolean" ||
      !Array.isArray(value.jira?.items) ||
      !Array.isArray(value.team?.consultants) ||
      !Array.isArray(value.requirementSets) ||
      !Array.isArray(value.plans)
    )
      throw new Error("HUMAN_PROJECT_CONTEXT_INVALID");
    if (value.projectOutputs !== undefined)
      validateProjectOutputContext(value.projectOutputs);
    if (
      value.followupTargets !== undefined &&
      (typeof value.followupTargetsComplete !== "boolean" ||
        !Array.isArray(value.followupTargets) ||
        value.followupTargets.some(
          (entry: HumanFollowupTargets) =>
            !entry ||
            typeof entry.agentId !== "string" ||
            !entry.agentId ||
            !Array.isArray(entry.tasks) ||
            entry.tasks.some(
              (task) =>
                !task ||
                typeof task.workItemId !== "string" ||
                !task.workItemId ||
                !Number.isSafeInteger(task.expectedVersion) ||
                task.expectedVersion < 1 ||
                typeof task.key !== "string" ||
                typeof task.title !== "string" ||
                !["continue", "question", "reply"].includes(task.mode),
            ) ||
            (entry.defaultTaskId !== undefined &&
              (!value.followupTargetsComplete ||
                !entry.tasks.some(
                  (task) => task.workItemId === entry.defaultTaskId,
                ))),
        ) ||
        new Set(
          value.followupTargets.map(
            (entry: HumanFollowupTargets) => entry.agentId,
          ),
        ).size !== value.followupTargets.length ||
        new Set(
          value.followupTargets.flatMap((entry: HumanFollowupTargets) =>
            entry.tasks.map((task) => task.workItemId),
          ),
        ).size !==
          value.followupTargets.reduce(
            (total: number, entry: HumanFollowupTargets) =>
              total + entry.tasks.length,
            0,
          ))
    ) {
      throw new Error("HUMAN_PROJECT_CONTEXT_INVALID");
    }
    return value;
  }
  /** Preserve the authored decision, idempotency identity and optional reply context, requiring typed committed or rejected receipts. */
  async submit(
    projectId: string,
    projectRevision: number,
    decision: Readonly<Record<string, unknown>>,
    idempotencyKey: string,
    replyToMessageId?: string,
  ): Promise<HumanProjectCommandResult> {
    const value = await this.send(projectId, {
      projectRevision,
      decision,
      idempotencyKey,
      ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
    });
    if (
      typeof value.commandId !== "string" ||
      !Array.isArray(value.receipts) ||
      value.receipts.some(
        (receipt: Record<string, unknown>) =>
          !["committed", "rejected"].includes(String(receipt.status)) ||
          typeof receipt.clientRef !== "string",
      )
    )
      throw new Error("HUMAN_PROJECT_RECEIPT_INVALID");
    return value;
  }

  /** Use GET for context and POST for decisions; propagate service refusals without inventing a fallback command. */
  private async send(projectId: string, body?: object) {
    const response = await this.request(
      new URL(
        `/phase10/projects/${encodeURIComponent(projectId)}/commands`,
        this.base,
      ),
      {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Accept: "application/json",
          "X-Orchestra-Session": this.bootstrap.sessionAuthorization,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
      },
    );
    if (!response.ok)
      throw serviceRequestFailure(response, "HUMAN_PROJECT_COMMAND_REFUSED");
    return response.json();
  }
}
