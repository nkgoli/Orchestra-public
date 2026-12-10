/** Binds authored requirement changes to committed chat sources and stable command identities. Accepted-head revisions require explicit impact assessment; conflicts propagate as typed failures. */
import {
  canonicalize,
  type CanonicalValue,
} from "../domain/index.js";
import type { ManagerRequirementAction } from "../ports/index.js";
import type {
  RequirementSetAuthority,
  RequirementSetService,
} from "./requirement-set-service.js";

/** Provides canonical requirement operations and deterministic identity/fingerprint generation. */
export interface ManagerRequirementCommandServiceDependencies {
  readonly requirementSets: Pick<
    RequirementSetService,
    "create" | "revise" | "propose" | "withdraw" | "load"
  >;
  readonly digest: (canonicalValue: string) => string;
  readonly uuid: (scope: string) => string;
}

/** Supplies the authored action batch, exact turn receipt and known committed message identities. */
export interface ApplyManagerRequirementActionsInput {
  readonly projectId: string;
  readonly sourceMessageId: string;
  readonly contextReceiptId: string;
  readonly actions: readonly ManagerRequirementAction[];
  readonly committedMessageIds: ReadonlySet<string>;
  readonly authority: RequirementSetAuthority;
}

/** Reports the requested action and resulting requirement version under its original client reference. */
export interface ManagerRequirementActionResult {
  readonly clientRef: string;
  readonly action: ManagerRequirementAction["action"];
  readonly requirementSetId: string;
  readonly expectedVersion: number;
  readonly currentVersion: number;
}

/**
 * Translates exact Project Lead requirement commands into the canonical
 * Requirement Set service. It generates identities and transport coordinates,
 * but never selects an action or authors requirement content (ADR-078).
 */
export class ManagerRequirementCommandService {
  readonly #dependencies: ManagerRequirementCommandServiceDependencies;

  /** Retains requirement persistence and hashing dependencies without deriving requirement content. */
  constructor(dependencies: ManagerRequirementCommandServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** Checks source and impact bindings, translates each authored action and rejects version or idempotency conflicts. */
  async apply(
    input: ApplyManagerRequirementActionsInput,
  ): Promise<readonly ManagerRequirementActionResult[]> {
    const results: ManagerRequirementActionResult[] = [];
    for (const action of input.actions) {
      this.#assertSourceBinding(action, input);
      if (action.action === "revise") {
        const current = await this.#dependencies.requirementSets.load(
          input.authority.tenantId,
          action.requirementSetId,
        );
        if (current.projectId !== input.projectId) {
          throw new Error("MANAGER_REQUIREMENT_PROJECT_MISMATCH");
        }
        if (current.acceptedHead !== undefined && action.impactAssessment === undefined) {
          throw new Error("MANAGER_REQUIREMENT_IMPACT_ASSESSMENT_REQUIRED");
        }
      }
      const commandScope = [
        "manager-requirement-action-v1",
        input.projectId,
        input.sourceMessageId,
        action.clientRef,
      ].join("\0");
      const idempotencyKey =
        `manager-requirement:${this.#dependencies.uuid(commandScope)}`;
      const idempotencyFingerprint = this.#dependencies.digest(
        canonicalize(action as unknown as CanonicalValue),
      );
      const generatedVersionId =
        `requirement-version:${this.#dependencies.uuid(`${commandScope}\0version`)}`;
      const result = action.action === "create"
        ? await this.#dependencies.requirementSets.create(
            {
              requirementSetId:
                `requirement-set:${this.#dependencies.uuid(`${commandScope}\0aggregate`)}`,
              versionId: generatedVersionId,
              content: action.content,
              contextReceiptId: input.contextReceiptId,
              policyVersion: "policy:progressive-requirements:v1",
              idempotencyKey,
              idempotencyFingerprint,
              expectedVersion: 0,
            },
            input.authority,
          )
        : action.action === "revise"
          ? await this.#dependencies.requirementSets.revise(
              {
                requirementSetId: action.requirementSetId,
                versionId: generatedVersionId,
                parentVersionId: action.parentVersionId,
                content: action.content,
                contextReceiptId: input.contextReceiptId,
                policyVersion: "policy:progressive-requirements:v1",
                idempotencyKey,
                idempotencyFingerprint,
                expectedVersion: action.expectedVersion,
                ...(action.impactAssessment === undefined
                  ? {}
                  : { impactAssessment: action.impactAssessment }),
              },
              input.authority,
            )
          : action.action === "propose"
            ? await this.#dependencies.requirementSets.propose(
                {
                  requirementSetId: action.requirementSetId,
                  versionId: action.versionId,
                  expectedVersion: action.expectedVersion,
                  idempotencyKey,
                  idempotencyFingerprint,
                },
                input.authority,
              )
            : await this.#dependencies.requirementSets.withdraw(
                {
                  requirementSetId: action.requirementSetId,
                  versionId: action.versionId,
                  expectedVersion: action.expectedVersion,
                  reasonRef: action.reasonRef,
                  idempotencyKey,
                  idempotencyFingerprint,
                },
                input.authority,
              );
      if (result.append.status === "versionConflict") {
        throw new Error("MANAGER_REQUIREMENT_VERSION_CONFLICT");
      }
      if (result.append.status === "idempotencyConflict") {
        throw new Error("MANAGER_REQUIREMENT_IDEMPOTENCY_CONFLICT");
      }
      results.push({
        clientRef: action.clientRef,
        action: action.action,
        requirementSetId: result.requestedState.id,
        expectedVersion: action.action === "create" ? 0 : action.expectedVersion,
        currentVersion: result.requestedState.version,
      });
    }
    return results;
  }

  /** Requires the causative committed chat source, except for direct authenticated human input, and rejects references to unknown chat messages. */
  #assertSourceBinding(
    action: ManagerRequirementAction,
    input: ApplyManagerRequirementActionsInput,
  ): void {
    if (action.action !== "create" && action.action !== "revise") return;
    const causativeSource = action.content.sources.find(
      (source) =>
        source.kind === "chatMessage" &&
        source.ref === input.sourceMessageId &&
        source.required,
    );
    const hasUnknownChatSource = action.content.sources.some(
      (source) =>
        source.kind === "chatMessage" &&
        !input.committedMessageIds.has(source.ref),
    );
    const directHumanSource = input.authority.actor.kind === "user" && input.committedMessageIds.has(input.sourceMessageId);
    if ((causativeSource === undefined && !directHumanSource) || hasUnknownChatSource) {
      throw new Error("MANAGER_REQUIREMENT_SOURCE_BINDING_INVALID");
    }
  }
}
