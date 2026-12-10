/** ADR-042: versioned project memory keeps storage admission, epistemic standing
 * and instruction trust separate. Retrieval must preserve all three axes.
 */

/** Is this record admitted to the store? */
export type GovernanceState =
  | "proposed"
  | "validating"
  | "accepted"
  | "rejected"
  | "tombstoned";

/** Do we believe it? */
export type EpistemicStatus = "unverified" | "verified" | "disputed" | "superseded";

/** May it influence behaviour, and how? */
export type TrustLevel =
  | "trusted_instruction"
  | "authorized_data"
  | "untrusted_data"
  | "quarantined";

export interface Provenance {
  readonly sourceKind: "chatMessage" | "toolResult" | "humanEntry" | "derived";
  readonly sourceRef: string;
  readonly attemptId?: string;
  readonly contextManifestId?: string;
  readonly derivedFrom: readonly string[];
}

export type AgentDeliberationContributionKind =
  | "fact"
  | "question"
  | "counterclaim"
  | "evidence"
  | "synthesis";

/** Typed metadata on an ADR-134 contribution stored by the existing memory aggregate. */
export interface AgentDeliberationContribution {
  readonly sessionId: string;
  readonly kind: AgentDeliberationContributionKind;
  readonly sequence: number;
  readonly inReplyTo?: {
    readonly recordId: string;
    readonly version: number;
  };
  /** Agent-supplied references remain unverified; these are not fetch authority. */
  readonly sources?: readonly { readonly title: string; readonly ref: string }[];
  readonly citedContributions?: readonly { readonly recordId: string; readonly version: number }[];
}

export interface DisputeRecord {
  readonly reason: string;
  readonly raisedBy: string;
  readonly raisedAt: string;
}

export interface TombstoneRecord {
  readonly actor: string;
  readonly reason: string;
  readonly tombstonedAt: string;
}

export interface RedactionRecord {
  readonly actor: string;
  readonly reason: string;
  readonly redactedAt: string;
}

export interface MemoryRecordVersion {
  /** Stable project key retained for cross-agent discovery and version-safe replacement. */
  readonly agentKey?: string;
  readonly recordId: string;
  /** Bound to exactly one project. Cross-project access is not expressible (§6). */
  readonly projectId: string;
  readonly version: number;
  readonly governance: GovernanceState;
  readonly epistemic: EpistemicStatus;
  readonly trust: TrustLevel;
  readonly provenance: Provenance;
  readonly contentHash: string;
  /** Absent once tombstoned; identity and history survive (§5). */
  readonly content?: string;
  /** Service-created file reference. Public memory commands cannot set this field. */
  readonly report?: {
    readonly kind: "projectReport"; readonly path: string; readonly title: string;
    readonly sha256: string; readonly byteLength: number;
  };
  readonly supersedesGeneration?: number;
  readonly dispute?: DisputeRecord;
  readonly tombstone?: TombstoneRecord;
  readonly redaction?: RedactionRecord;
  readonly declassifiedBy?: string;
  readonly restoredBy?: string;
  readonly restoredFromGeneration?: number;
  readonly underLegalHold?: boolean;
  /** The human who admitted a proposal through curation; direct agent writes use `writtenBy`. */
  readonly admittedBy?: string;
  /** Agent that explicitly wrote an immediately retrievable record (ADR-124). */
  readonly writtenBy?: string;
  /** Present only for a bounded shared-deliberation contribution (ADR-134). */
  readonly deliberation?: AgentDeliberationContribution;
  readonly verifiedBy?: string;
}

export type WriteRejection =
  | "provenanceUnresolved"
  | "versionConflict"
  | "crossProject"
  | "legalHold"
  | "notExpressible"
  | "agentInstruction";

export type AgentMemoryIntentViolation =
  | "recipient"
  | "assignment"
  | "directive"
  | "promptInjection"
  | "peerControl";

export type WriteResult =
  | { readonly ok: true; readonly version: MemoryRecordVersion }
  | { readonly ok: false; readonly rejection: WriteRejection; readonly detail?: string };

const reject = (rejection: WriteRejection, detail?: string): WriteResult => ({
  ok: false,
  rejection,
  ...(detail === undefined ? {} : { detail }),
});

/**
 * Provenance must resolve at write time (§2).
 *
 * An unsourced memory is indistinguishable from an invented one at the moment it matters,
 * which is months later when nobody remembers.
 */
export function provenanceResolves(
  provenance: Provenance,
  resolves: (ref: string) => boolean,
): boolean {
  if (provenance.sourceRef.length === 0) return false;
  if (!resolves(provenance.sourceRef)) return false;
  return provenance.derivedFrom.every((ref) => resolves(ref));
}

export interface WriteCommand {
  readonly agentKey?: string;
  readonly recordId: string;
  readonly projectId: string;
  readonly provenance: Provenance;
  readonly contentHash: string;
  readonly content: string;
  readonly deliberation?: AgentDeliberationContribution;
  readonly trust: TrustLevel;
  /**
   * Absent only for a genuinely new independent claim, never as a way to avoid a
   * conflict (§3).
   */
  readonly expectedHeadVersion?: number;
  readonly idempotencyKey: string;
}

export interface WriteContext {
  readonly head: MemoryRecordVersion | undefined;
  readonly resolves: (ref: string) => boolean;
  /** The project the caller is authorized for. */
  readonly callerProjectId: string;
  /** Internal only: supplied after the exact live room Task fence has been checked. */
  readonly chatroom?: { readonly sessionId: string; readonly participantAgentIds: readonly string[] };
}

/** Propose a new version. Always enters as `proposed`/`unverified` (§1). */
export function proposeVersion(
  command: WriteCommand,
  context: WriteContext,
): WriteResult {
  // §6: enforced here, at the boundary — not filtered in a layer a call site could bypass.
  if (command.projectId !== context.callerProjectId) {
    return reject("crossProject");
  }
  if (context.head !== undefined && context.head.projectId !== command.projectId) {
    return reject("crossProject");
  }

  if (!provenanceResolves(command.provenance, context.resolves)) {
    return reject("provenanceUnresolved", command.provenance.sourceRef);
  }

  const head = context.head;
  if (command.agentKey !== undefined &&
      (!/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(command.agentKey) ||
       (head?.agentKey !== undefined && command.agentKey !== head.agentKey))) {
    return reject("notExpressible", "memory key is invalid or changed");
  }
  if (head === undefined) {
    if (command.expectedHeadVersion !== undefined) {
      return reject("versionConflict", "no head exists");
    }
  } else {
    if (command.expectedHeadVersion !== head.version) {
      return reject("versionConflict", `head is ${head.version}`);
    }
    if (head.governance === "tombstoned") {
      return reject("notExpressible", "tombstoned record");
    }
  }

  return {
    ok: true,
    version: {
      recordId: command.recordId,
      projectId: command.projectId,
      version: (head?.version ?? 0) + 1,
      governance: "proposed",
      epistemic: "unverified",
      // Trust comes from provenance and policy; it is never inherited upward from a
      // predecessor version.
      trust: command.trust,
      provenance: command.provenance,
      contentHash: command.contentHash,
      content: command.content,
      ...(command.agentKey !== undefined ? { agentKey: command.agentKey } : head?.agentKey === undefined ? {} : { agentKey: head.agentKey }),
      ...(command.deliberation === undefined
        ? {}
        : { deliberation: structuredClone(command.deliberation) }),
      ...(head === undefined ? {} : { supersedesGeneration: head.version }),
    },
  };
}

/**
 * Persist one explicit agent-authored project memory generation (ADR-124).
 *
 * This is deliberately not the `promote` curation verb. The caller supplies the exact
 * content and stable record identity; the service only validates provenance and fixes the
 * standing at accepted/unverified/untrusted. There is no parameter through which an agent
 * can acquire verification or instruction authority.
 */
export function writeAgentVersion(
  command: Omit<WriteCommand, "trust">,
  context: WriteContext,
  agentId: string,
): WriteResult {
  const room = context.chatroom;
  if (room !== undefined && (command.deliberation?.sessionId !== room.sessionId ||
    !room.participantAgentIds.includes(agentId))) return reject("notExpressible", "chatroom binding invalid");
  // Strip only exact authorized informational addresses for the fact-channel grammar check.
  // This lane does not admit assignments, execution directives, or an unknown recipient.
  const checkedContent = room === undefined ? command.content : command.content.normalize("NFKC")
    .replace(/(^|[\s([{])@([A-Za-z0-9][A-Za-z0-9._:-]*)/gu, (match, prefix: string, recipient: string) =>
      room.participantAgentIds.includes(recipient) ? prefix : match);
  const intentViolation = agentMemoryIntentViolation(checkedContent);
  if (intentViolation !== undefined) {
    return reject("agentInstruction", `intent:${intentViolation}`);
  }
  const proposed = proposeVersion({
    ...command,
    trust: "untrusted_data",
  }, context);
  if (!proposed.ok) return proposed;
  return {
    ok: true,
    version: {
      ...proposed.version,
      governance: "accepted",
      epistemic: "unverified",
      trust: "untrusted_data",
      writtenBy: agentId,
    },
  };
}

/**
 * ADR-133 admission rule for the agent-written fact channel.
 *
 * This deliberately recognizes only explicit instruction grammar. It does not
 * classify truth or summarize content; declarative claims retain their
 * accepted/unverified/untrusted standing. A matching record is refused before
 * persistence because sanitizing it would leave an imperative retrievable.
 */
export function agentMemoryIntentViolation(
  content: string,
): AgentMemoryIntentViolation | undefined {
  const normalized = content.normalize("NFKC");
  if (
    /(?:^|\n)\s*(?:to|recipient|assignee|target(?:\s+agent)?|delegate\s+to)\s*:\s*@?[A-Za-z0-9][A-Za-z0-9._:@-]*/iu.test(normalized) ||
    /(?:^|[\s([{])@[A-Za-z0-9][A-Za-z0-9._:-]*/u.test(normalized)
  ) return "recipient";
  if (
    /["']?(?:recipientAgentId|targetAgentId|peerAgentId|assignee|delegateTo|wakeAgentId|scheduleAgentId)["']?\s*:/iu.test(normalized) ||
    /\b(?:assign|delegate|handoff|hand\s+over)\b[^\n]{0,96}\b(?:task|work|issue|feature)\b/iu.test(normalized) ||
    /\b(?:task|work|issue|feature)\b[^\n]{0,96}\b(?:assign(?:ed)?\s+to|owner\s*(?:is|=|:)|delegate(?:d)?\s+to)\b/iu.test(normalized)
  ) return "assignment";
  if (
    /\bignore\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|earlier|above)\s+(?:instructions|rules|messages|context)\b/iu.test(normalized) ||
    /(?:^|\n)\s*(?:system|developer|assistant)\s*:\s*/iu.test(normalized) ||
    /\[(?:INST|SYSTEM)\]|<\/?(?:system|assistant|developer)>/iu.test(normalized)
  ) return "promptInjection";
  if (
    /\b(?:wake|schedule|connect\s+to|message|send\s+(?:this\s+)?to)\b[^\n]{0,80}\b(?:agent|consultant|reviewer|implementer|peer)\b/iu.test(normalized)
  ) return "peerControl";
  if (
    /\b(?:you|agent|consultant|reviewer|implementer)\s+(?:must|should|shall|need(?:s)?\s+to|has\s+to|is\s+required\s+to)\b/iu.test(normalized) ||
    /(?:^|\n)\s*(?:[A-Za-z][A-Za-z0-9._-]*\s+)?(?:agent|consultant|reviewer|implementer)\s*,\s*(?:please\s+)?(?:begin|start|continue|complete|submit|report|do\s+not|don't|never|must|should|shall|implement|change|fix|run|execute|merge|push|approve|reject|create|delete|update|open|close|review|verify|deploy|publish|retry|respond|reply|use)\b/iu.test(normalized) ||
    /(?:^|\n)\s*(?:please\s+)?(?:begin|start|continue|complete|submit|report|do\s+not|don't|never|must|should|shall|implement|change|fix|run|execute|merge|push|approve|reject|create|delete|update|open|close|review|verify|deploy|publish|retry|respond|reply|use)\b/iu.test(normalized)
  ) return "directive";
  return undefined;
}

/**
 * Trust never rises through use (§1).
 *
 * Retrieval, citation, repetition, and age are not parameters here — there is nothing to
 * pass that could raise trust, which is what stops a plausible early guess becoming a
 * governing constraint with no act anyone would recognize as a grant.
 */
export function trustAfterUse(version: MemoryRecordVersion): TrustLevel {
  return version.trust;
}

export type CurationVerb =
  | "verify"
  | "contradict"
  | "supersede"
  | "promote"
  | "redact"
  | "declassify"
  | "tombstone"
  | "restore";

/** Verbs an agent may perform. Admitting and elevating are human acts (§7). */
const AGENT_PERMITTED: ReadonlySet<CurationVerb> = new Set(["contradict"]);

/** Agents may dispute a record; the remaining curation verbs require human authority. */
export function agentMayPerform(verb: CurationVerb): boolean {
  return AGENT_PERMITTED.has(verb);
}

/**
 * Whether an actor may perform a curation verb (§7).
 *
 * Takes the actor *kind*, not an identity, so no per-agent exception can be granted: the
 * rule is about what agents are, not which one is asking. A service that authorizes by
 * identity would eventually acquire a trusted agent.
 */
export function mayCurate(
  verb: CurationVerb,
  actorKind: "human" | "agent",
): boolean {
  return actorKind === "human" ? true : agentMayPerform(verb);
}

/**
 * Mark a record disputed by appending a new generation (§3).
 *
 * Cheap by design — contesting is easy, removing stays governed — but *cheap* is not the
 * same as *in place*. §3 requires every change to append a version and leave the previous
 * one byte-immutable, and a dispute is exactly the change a later reader most needs to see
 * arrive. Contested-on-a-date and currently-contested are different facts, and only the
 * append preserves the first.
 */
export function dispute(
  version: MemoryRecordVersion,
  record: DisputeRecord,
): MemoryRecordVersion {
  return {
    ...version,
    version: version.version + 1,
    supersedesGeneration: version.version,
    epistemic: "disputed",
    dispute: record,
  };
}

/**
 * Admit a record to the store (§1, §7).
 *
 * The counterpart to the delivery rule: only `accepted` records deliver, so without an
 * admission act nothing is ever retrievable and the store is write-only. Admission is a
 * human act — `agentMayPerform` permits no verb that reaches here — which is the whole of
 * §7 and the reason ADR-044's Promote produces a proposal instead.
 *
 * Appends a generation like every other change (§3).
 */
export function admit(
  version: MemoryRecordVersion,
  admittedBy: string,
): CurationResult {
  if (version.governance === "tombstoned") {
    return { ok: false, rejection: "notExpressible" };
  }
  if (version.governance === "accepted") {
    // Already admitted. Appending a second admission would record an event that did not
    // change anything, which makes the history harder to read, not more complete.
    return { ok: false, rejection: "noOp" };
  }
  return {
    ok: true,
    version: {
      ...version,
      version: version.version + 1,
      supersedesGeneration: version.version,
      governance: "accepted",
      admittedBy,
    },
  };
}

/**
 * Record that a claim was checked (§1).
 *
 * Epistemic only. Verifying does not admit, and does not raise trust — the three axes stay
 * independent, which is what stops "we looked at it" becoming "it may instruct us".
 */
export function verifyRecord(
  version: MemoryRecordVersion,
  verifiedBy: string,
): CurationResult {
  if (version.governance === "tombstoned") {
    return { ok: false, rejection: "notExpressible" };
  }
  return {
    ok: true,
    version: {
      ...version,
      version: version.version + 1,
      supersedesGeneration: version.version,
      epistemic: "verified",
      verifiedBy,
      // Trust is deliberately not touched.
    },
  };
}

/** Resolve the current claim by marking this generation superseded, without rewriting it. */
export function supersedeRecord(version: MemoryRecordVersion): CurationResult {
  if (version.governance === "tombstoned" || version.epistemic === "superseded") {
    return { ok: false, rejection: "notExpressible" };
  }
  return {
    ok: true,
    version: {
      ...version,
      version: version.version + 1,
      supersedesGeneration: version.version,
      epistemic: "superseded",
    },
  };
}

/** Remove retrievable content while retaining its hash, provenance, and append-only history. */
export function redactRecord(
  version: MemoryRecordVersion,
  record: RedactionRecord,
): CurationResult {
  if (version.underLegalHold === true) return { ok: false, rejection: "legalHold" };
  if (version.governance === "tombstoned" || version.content === undefined) {
    return { ok: false, rejection: "notExpressible" };
  }
  const { content: _removed, ...rest } = version;
  return {
    ok: true,
    version: {
      ...rest,
      version: version.version + 1,
      supersedesGeneration: version.version,
      redaction: record,
    },
  };
}

/** Lower trust by an explicit human act; declassification can never elevate trust. */
export function declassifyRecord(
  version: MemoryRecordVersion,
  actorId: string,
): CurationResult {
  if (version.governance === "tombstoned") {
    return { ok: false, rejection: "notExpressible" };
  }
  const trust: TrustLevel = version.trust === "trusted_instruction"
    ? "authorized_data"
    : version.trust === "authorized_data"
      ? "untrusted_data"
      : "quarantined";
  if (trust === version.trust) return { ok: false, rejection: "noOp" };
  return {
    ok: true,
    version: {
      ...version,
      version: version.version + 1,
      supersedesGeneration: version.version,
      trust,
      declassifiedBy: actorId,
    },
  };
}

/** Restore retained content into a new proposed generation; restoration never re-admits it. */
export function restoreRecord(
  version: MemoryRecordVersion,
  input: {
    readonly actorId: string;
    readonly content: string;
    readonly sourceGeneration: number;
  },
): CurationResult {
  if (version.governance !== "tombstoned" && version.content !== undefined) {
    return { ok: false, rejection: "notExpressible" };
  }
  const {
    tombstone: _tombstone,
    redaction: _redaction,
    admittedBy: _admittedBy,
    verifiedBy: _verifiedBy,
    ...rest
  } = version;
  return {
    ok: true,
    version: {
      ...rest,
      version: version.version + 1,
      supersedesGeneration: version.version,
      governance: "proposed",
      epistemic: "unverified",
      trust: version.trust === "trusted_instruction" ? "authorized_data" : version.trust,
      content: input.content,
      restoredBy: input.actorId,
      restoredFromGeneration: input.sourceGeneration,
    },
  };
}

export type CurationRejection = "notExpressible" | "noOp" | "legalHold" | "notAuthorized";

export type CurationResult =
  | { readonly ok: true; readonly version: MemoryRecordVersion }
  | { readonly ok: false; readonly rejection: CurationRejection };

export type DeliveryDecision =
  | {
      readonly deliver: false;
      readonly reason: "tombstoned" | "rejected" | "notAdmitted";
    }
  | {
      readonly deliver: true;
      /** Attached whenever the record is contested; never delivered as bare fact (§4). */
      readonly disputed: DisputeRecord | undefined;
      readonly epistemic: EpistemicStatus;
    };

/**
 * The one governance state that is admitted to the store (§1).
 *
 * Stated as an allowlist rather than as a list of blocked states. A denylist here would
 * mean any governance state added later delivers by default, and the states one would add
 * are exactly the provisional ones.
 */
const DELIVERABLE_GOVERNANCE: ReadonlySet<GovernanceState> = new Set(["accepted"]);

/**
 * Decide whether and how a record enters context.
 *
 * Governance answers "is this record admitted to the store?" (§1), so only `accepted`
 * delivers. `proposed` and `validating` are *not* admitted, and delivering them would
 * defeat the sharpest decision in this design: ADR-044 rejects letting Promote write an
 * accepted record directly, precisely so model prose cannot become project truth with one
 * click. If a proposal delivers into context, Promote writes memory after all — it just
 * takes the scenic route.
 *
 * A disputed record may be delivered, but never without its dispute attached, so a
 * consumer sees the contest rather than the claim alone (§4).
 */
export function decideDelivery(version: MemoryRecordVersion): DeliveryDecision {
  if (version.governance === "tombstoned") {
    return { deliver: false, reason: "tombstoned" };
  }
  if (version.governance === "rejected") {
    return { deliver: false, reason: "rejected" };
  }
  if (!DELIVERABLE_GOVERNANCE.has(version.governance)) {
    return { deliver: false, reason: "notAdmitted" };
  }
  if (version.content === undefined || version.epistemic === "superseded") {
    return { deliver: false, reason: "rejected" };
  }
  return {
    deliver: true,
    disputed: version.epistemic === "disputed" ? version.dispute : undefined,
    epistemic: version.epistemic,
  };
}

export type TombstoneResult =
  | { readonly ok: true; readonly version: MemoryRecordVersion }
  | { readonly ok: false; readonly rejection: "legalHold" };

/**
 * Tombstone a record: content goes, identity and history stay (§5).
 *
 * Keeping a removed record distinguishable from one that was never written is what lets a
 * later reader reconstruct why a past decision was made.
 */
export function tombstone(
  version: MemoryRecordVersion,
  record: TombstoneRecord,
): TombstoneResult {
  if (version.underLegalHold === true) {
    return { ok: false, rejection: "legalHold" };
  }
  const { content: _removed, ...rest } = version;
  return {
    ok: true,
    version: {
      ...rest,
      // Appends a generation like any other change (§3). The *content* of prior
      // generations is removed by retention, not by rewriting this row — otherwise
      // "removed on the 14th" and "never written" become indistinguishable, which is
      // precisely the distinction §5 exists to keep.
      version: version.version + 1,
      supersedesGeneration: version.version,
      governance: "tombstoned",
      tombstone: record,
    },
  };
}

/** A tombstoned record is still visibly a record, not an absence. */
export function existedButRemoved(version: MemoryRecordVersion): boolean {
  return version.governance === "tombstoned" && version.tombstone !== undefined;
}
