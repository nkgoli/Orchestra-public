/** Render service-projected memory provenance, delivery and curation previews; UI expansion and tab selection confer no memory authority. */

import { useState, type ReactNode } from "react";
import type {
  MemoryCurationPreview,
  MemoryCurationVerb,
  MemoryInspectorItem,
  MemoryInspectorView as MemoryInspectorProjection,
} from "../core/memory-inspector.js";
import { TechnicalCollaborationView } from "./TechnicalCollaborationView.js";
import { ExpandableText } from "./ExpandableText.js";

export interface MemoryInspectorViewProps {
  readonly projection?: MemoryInspectorProjection;
  /** MEM-110: open this record's detail in its own workspace tab. */
  readonly onOpenRecord?: (recordId: string, title: string) => void;
  /** Record ids that already own a detail tab, so lanes can mark them. */
  readonly openRecordIds?: readonly string[];
  readonly commands?: {
    readonly preview: (recordId: string, verb: MemoryCurationVerb) => void;
    readonly commit: (preview: MemoryCurationPreview) => void;
  };
}

/** Abbreviate long turn identifiers for display while callers retain the complete value in accessible text. */
function compactTurnId(turnId: string): string {
  if (turnId.length <= 20) return turnId;
  return `${turnId.slice(0, 8)}…${turnId.slice(-8)}`;
}

/** MEM-110/111: show one collapsible origin lane; empty lanes stay inert and expansion remains local to this mounted view. */
function MemoryLane({
  eyebrow,
  heading,
  headingId,
  count,
  empty,
  expanded,
  onToggle,
  children,
}: {
  readonly eyebrow: string;
  readonly heading: string;
  readonly headingId: string;
  readonly count: number;
  readonly empty: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly children: ReactNode;
}) {
  const populated = count > 0;
  return (
    <section
      className="memory-lane"
      aria-labelledby={headingId}
      data-expanded={populated && expanded ? "true" : undefined}
      data-empty={populated ? undefined : "true"}
    >
      <button
        type="button"
        className="memory-lane__row"
        onClick={onToggle}
        disabled={!populated}
        {...(populated ? { "aria-expanded": expanded } : {})}
      >
        <span className="memory-lane__twisty" data-leaf={populated ? undefined : "true"} aria-hidden="true" />
        <span className="memory-lane__label">
          <span className="memory-lane__eyebrow">{eyebrow}</span>
          <span className="memory-lane__heading" id={headingId}>{heading}</span>
        </span>
        <span className="memory-lane__count">{count}</span>
        {!populated && <span className="memory-lane__empty">{empty}</span>}
      </button>
      {populated && expanded && <div className="memory-lane__items">{children}</div>}
    </section>
  );
}

/** Present observed, recorded, shared and delivered memory lanes, matching delivery by exact record/version coordinates. */
export function MemoryInspectorView({
  projection,
  commands,
  onOpenRecord,
  openRecordIds,
}: MemoryInspectorViewProps) {
  // Per-session lane expansion. A lane absent from the map falls back to its
  // default, so a lane that gains its first record on a later projection push is
  // never forced open under the reader.
  const [openLanes, setOpenLanes] = useState<Readonly<Record<string, boolean>>>({});

  /** Toggle this lane’s local expansion, defaulting only observed continuity to open. */
  const toggleLane = (laneId: string): void =>

    setOpenLanes((current) => ({
      ...current,
      [laneId]: !(current[laneId] ?? laneId === "observed"),
    }));
  if (projection === undefined) {
    return (
      <section className="memory-inspector memory-inspector--unavailable" aria-labelledby="memory-inspector-title">
        <header className="memory-inspector__header">
          <div>
            <p className="memory-inspector__eyebrow">Project memory</p>
            <h1 id="memory-inspector-title">What the agents remember</h1>
            <p>Project memory isn&apos;t available yet. It appears here once Orchestra has read it.</p>
          </div>
        </header>
      </section>
    );
  }

  return (
    <section className="memory-inspector" aria-labelledby="memory-inspector-title">
      <header className="memory-inspector__header">
        <div>
          <p className="memory-inspector__eyebrow">Project memory</p>
          <h1 id="memory-inspector-title">What the agents remember</h1>
          <p>Facts and notes the agents can draw on in this project, and what was sent with the Agent&apos;s latest turn.</p>
        </div>
        <span className="memory-inspector__scope">This project only</span>
      </header>

      <div className="memory-inspector__summary" aria-label="Memory summary">
        <MemoryMetric label="Facts Orchestra saw" value={projection.observed.length} />
        <MemoryMetric label="Notes agents saved" value={projection.current.length} />
        <MemoryMetric label="Team discussion" value={projection.deliberation?.length ?? 0} />
        <MemoryMetric label="Sent with the last turn" value={projection.delivered.length} />
      </div>

      <TechnicalCollaborationView projection={projection.technicalCollaboration} />

      {projection.nonportableContext.length > 0 && (
        <section className="memory-inspector__nonportable" aria-labelledby="memory-nonportable-title">
          <h2 id="memory-nonportable-title">Context only one provider holds</h2>
          <p>These belong to a provider&apos;s own session, so they can&apos;t move with the project.</p>
          <ul>
            {projection.nonportableContext.map((item, index) => (
              <li key={`${item.kind}:${index}`}>
                <strong>{item.kind === "providerSession" ? "Provider session" : "Opaque continuation"}</strong>
                <span>{item.label}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <MemoryLane
        eyebrow="Recorded by Orchestra"
        heading="Facts Orchestra saw"
        headingId="memory-observed-title"
        count={projection.observed.length}
        empty={"Nothing recorded yet."}
        expanded={openLanes["observed"] ?? true}
        onToggle={() => toggleLane("observed")}
      >
          <div className="memory-inspector__records" aria-label="Facts Orchestra saw">
            {projection.observed.map((item) => {
              const delivery = projection.delivered.find((candidate) =>
                candidate.recordId === item.recordId && candidate.version === item.version
              );
              return (
                <MemoryRecord
                  key={`${item.recordId}:${item.version}`}
                  {...(onOpenRecord === undefined
                    ? {}
                    : { onOpen: () => onOpenRecord(item.recordId, item.title) })}
                  opened={(openRecordIds ?? []).includes(item.recordId)}
                  item={item}
                  stage="current"
                  delivered={delivery !== undefined}
                />
              );
            })}
          </div>
      </MemoryLane>

      <MemoryLane
        eyebrow="Saved by agents"
        heading="Notes agents saved"
        headingId="memory-current-title"
        count={projection.current.length}
        empty={"No agent has saved a note yet."}
        expanded={openLanes["current"] ?? false}
        onToggle={() => toggleLane("current")}
      >
        <div className="memory-inspector__records" aria-label="Current project memory">
          {projection.current.map((item) => {
            const delivery = projection.delivered.find((candidate) =>
              candidate.recordId === item.recordId && candidate.version === item.version
            );
            return (
            <MemoryRecord
              key={`${item.recordId}:${item.version}`}
              {...(onOpenRecord === undefined
                ? {}
                : { onOpen: () => onOpenRecord(item.recordId, item.title) })}
              opened={(openRecordIds ?? []).includes(item.recordId)}
              item={item}
              stage="current"
              delivered={delivery !== undefined}
              preview={
                projection.preview?.recordId === item.recordId
                  ? projection.preview
                  : undefined
              }
              pendingActionHash={projection.pendingActionHash}
              commands={commands}
            />
            );
          })}
        </div>
      </MemoryLane>

      <MemoryLane
        eyebrow="Shared by agents"
        heading="Team discussion"
        headingId="memory-deliberation-title"
        count={projection.deliberation?.length ?? 0}
        empty={"No shared discussion yet."}
        expanded={openLanes["deliberation"] ?? false}
        onToggle={() => toggleLane("deliberation")}
      >
          <div className="memory-inspector__records" aria-label="Shared agent deliberation">
            {(projection.deliberation ?? []).map((item) => (
              <MemoryRecord
                key={`deliberation:${item.recordId}:${item.version}`}
                {...(onOpenRecord === undefined
                  ? {}
                  : { onOpen: () => onOpenRecord(item.recordId, item.title) })}
                opened={(openRecordIds ?? []).includes(item.recordId)}
                item={item}
                stage="deliberation"
                delivered={projection.delivered.some((candidate) =>
                  candidate.recordId === item.recordId && candidate.version === item.version
                )}
                preview={
                  projection.preview?.recordId === item.recordId
                    ? projection.preview
                    : undefined
                }
                pendingActionHash={projection.pendingActionHash}
                commands={commands}
              />
            ))}
          </div>
      </MemoryLane>

      <MemoryLane
        eyebrow="Latest Agent turn"
        heading="Sent with the last turn"
        headingId="memory-delivered-title"
        count={projection.delivered.length}
        empty={projection.hasDeliveredTurn
              ? "Nothing from memory was sent with this turn."
              : "No Agent turn has run yet."}
        expanded={openLanes["delivered"] ?? false}
        onToggle={() => toggleLane("delivered")}
      >
          <div className="memory-inspector__records" aria-label="Delivered memory items">
            {projection.delivered.map((item) => (
              <MemoryRecord
                key={`delivered:${item.recordId}:${item.version}`}
                {...(onOpenRecord === undefined
                  ? {}
                  : { onOpen: () => onOpenRecord(item.recordId, item.title) })}
                opened={(openRecordIds ?? []).includes(item.recordId)}
                item={item}
                stage="delivered"
                delivered
              />
            ))}
          </div>
      </MemoryLane>

      <details className="memory-inspector__technical">
        <summary>Technical details</summary>
        <p>{projection.completenessNotice}</p>
        {projection.hasDeliveredTurn && (
          <p>
            Latest turn{" "}
            <code aria-label={`Turn identifier ${projection.turnId}`} title={projection.turnId}>
              {compactTurnId(projection.turnId)}
            </code>
          </p>
        )}
      </details>

      {projection.knownExclusions.length > 0 && (
        <section className="memory-inspector__exclusions" aria-labelledby="memory-exclusions-title">
          <h2 id="memory-exclusions-title">Left out of the agents&apos; memory</h2>
          <ul>
            {projection.knownExclusions.map((exclusion) => (
              <li key={exclusion.recordId}>
                <strong>{exclusion.recordId}</strong>
                <span>{exclusion.reason}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

/** MEM-110/111: resolve a detail tab from the live projection so updated versions and available curation actions replace stale tab state. */
export function MemoryRecordDetailView({
  projection,
  recordId,
  commands,
}: {
  readonly projection: MemoryInspectorProjection;
  readonly recordId: string;
  readonly commands?: MemoryInspectorViewProps["commands"];
}) {
  const inCurrent = projection.current.find((item) => item.recordId === recordId);

  const inDeliberation = (projection.deliberation ?? []).find(
    (item) => item.recordId === recordId,
  );
  const inObserved = projection.observed.find((item) => item.recordId === recordId);
  const inDelivered = projection.delivered.find((item) => item.recordId === recordId);

  const item = inCurrent ?? inDeliberation ?? inObserved ?? inDelivered;
  if (item === undefined) {
    return (
      <section className="memory-detail memory-detail--absent" aria-label="Memory record">
        <p role="status">
          This memory is no longer in view. It may have been replaced or removed.
        </p>
      </section>
    );
  }

  const stage: "current" | "delivered" | "deliberation" =
    inCurrent !== undefined
      ? "current"
      : inDeliberation !== undefined
        ? "deliberation"
        : "delivered";

  // Observed continuity and delivered receipts are read-only projections; only a
  // current recorded-memory or deliberation record receives the curation port.
  const curatable = inCurrent !== undefined || inDeliberation !== undefined;

  return (
    <section className="memory-detail" aria-label={`Memory record ${item.recordId}`}>
      <MemoryRecord
        item={item}
        stage={stage}
        delivered={inDelivered !== undefined}
        {...(curatable && projection.preview?.recordId === item.recordId
          ? { preview: projection.preview }
          : {})}
        {...(curatable && projection.pendingActionHash !== undefined
          ? { pendingActionHash: projection.pendingActionHash }
          : {})}
        {...(curatable && commands !== undefined ? { commands } : {})}
      />
    </section>
  );
}

/** Render a record’s trust/provenance and only the curation actions supplied by its current projection. */
function MemoryRecord({
  item,
  stage,
  delivered,
  preview,
  pendingActionHash,
  commands,
  onOpen,
  opened,
}: {
  readonly item: MemoryInspectorItem;
  readonly stage: "current" | "delivered" | "deliberation";
  readonly delivered: boolean;
  readonly preview?: MemoryCurationPreview;
  readonly pendingActionHash?: string;
  readonly commands?: MemoryInspectorViewProps["commands"];
  readonly onOpen?: () => void;
  readonly opened?: boolean;
}) {
  const pending =
    preview !== undefined && pendingActionHash === preview.actionHash;
  return (
    <article className="memory-record">
      <header className="memory-record__header">
        <div>
          <p>{stage === "current" ? "Current memory" : stage === "deliberation" ? "Shared contribution" : "Delivered memory"}</p>
          <h2>{item.title}</h2>
          <code>{item.recordId}</code>
        </div>
        <span>{item.governance}</span>
        {onOpen !== undefined && (
          <button
            type="button"
            className="memory-record__open"
            data-opened={opened === true ? "true" : undefined}
            aria-label={`Open memory record ${item.recordId} in a tab`}
            onClick={onOpen}
          >
            {opened === true ? "Opened" : "Open"}
          </button>
        )}
      </header>

      <div className="memory-record__flow" aria-label={`Memory path: ${originLabel(item.origin)}, ${item.governance}, ${item.epistemic}, ${delivered ? "delivered" : "not delivered"}`}>
        <span>{originLabel(item.origin)}</span>
        <i aria-hidden="true">→</i>
        <span>{item.governance}</span>
        <i aria-hidden="true">→</i>
        <span>{item.epistemic}</span>
        <i aria-hidden="true">→</i>
        <span className={delivered ? "memory-record__flow-delivered" : undefined}>
          {delivered ? "Delivered" : "Available"}
        </span>
      </div>

      <div className="memory-record__content" role="note" aria-label={item.factKind === "communication" ? "Historical communication — unverified claims" : item.origin === "orchestraObserved" ? "Committed Orchestra continuity fact" : "Untrusted recorded memory content"}>
        <strong>{item.factKind === "communication" ? "Automatically preserved communication — claims unverified" : item.origin === "orchestraObserved" ? "Committed service projection" : "Untrusted recorded data"}</strong>
        <ExpandableText source={item.content} />
      </div>

      <details className="memory-record__details">
        <summary>Provenance and delivery details</summary>
      <dl className="memory-record__facts">
        <Fact label="Origin" value={originLabel(item.origin)} />
        <Fact label="Fact kind" value={item.factKind} />
        <Fact label="Version" value={String(item.version)} />
        <Fact label="Content hash" value={item.contentHash} code />
        <Fact label="Source" value={item.source} />
        <Fact label="Derivation" value={list(item.derivation)} />
        <Fact label="Epistemic state" value={item.epistemic} />
        <Fact label="Trust" value={item.trust} />
        <Fact label="Classification" value={item.classification} />
        <Fact label="Readers" value={list(item.readers)} />
        <Fact label="Destinations" value={list(item.destinations)} />
        <Fact label="Locality" value={item.locality} />
        <Fact label="Fresh at" value={item.freshAt} />
        {item.expiresAt !== undefined && <Fact label="Expires at" value={item.expiresAt} />}
        <Fact label="Included because" value={item.inclusionReason} />
        {item.writtenBy !== undefined && <Fact label="Written by" value={item.writtenBy} />}
        {item.deliberation !== undefined && (
          <>
            <Fact label="Deliberation session" value={item.deliberation.sessionId} code />
            <Fact label="Contribution" value={`${item.deliberation.kind} · ${item.deliberation.sequence}`} />
            {item.deliberation.inReplyTo !== undefined && (
              <Fact
                label="Replies to"
                value={`${item.deliberation.inReplyTo.recordId}@${item.deliberation.inReplyTo.version}`}
                code
              />
            )}
          </>
        )}
        {item.attemptId !== undefined && <Fact label="Attempt" value={item.attemptId} code />}
        {item.contextReceiptId !== undefined && <Fact label="Context receipt" value={item.contextReceiptId} code />}
      </dl>
      </details>

      {commands !== undefined && item.availableActions.length > 0 && (
        <div className="memory-record__actions" aria-label={`Curate ${item.recordId}`}>
          {item.availableActions.map((verb) => (
            <button
              key={verb}
              type="button"
              onClick={() => commands.preview(item.recordId, verb)}
            >
              Preview {verbLabel(verb)}
            </button>
          ))}
        </div>
      )}

      {preview !== undefined && (
        <InvalidationPreview
          preview={preview}
          pending={pending}
          onCommit={commands === undefined ? undefined : () => commands.commit(preview)}
        />
      )}
    </article>
  );
}

/** Display a supplied lane count without inferring missing or undisclosed records. */
function MemoryMetric({ label, value }: { readonly label: string; readonly value: number }) {
  return (
    <div>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

/** Show the exact service-authored impact and pending action hash before forwarding an explicit commit. */
function InvalidationPreview({
  preview,
  pending,
  onCommit,
}: {
  readonly preview: MemoryCurationPreview;
  readonly pending: boolean;
  readonly onCommit?: () => void;
}) {
  return (
    <section className="memory-preview" aria-labelledby={`memory-preview-${preview.actionHash}`}>
      <header>
        <div>
          <p>Exact server preview</p>
          <h3 id={`memory-preview-${preview.actionHash}`}>{verbLabel(preview.verb)} invalidation</h3>
        </div>
        <span>Version {preview.recordVersion}</span>
      </header>
      <dl>
        <Fact label="Snapshots invalidated" value={list(preview.snapshotIds)} />
        <Fact label="Caches dropped" value={list(preview.cacheKeys)} />
        <Fact label="Handoffs affected" value={list(preview.handoffIds)} />
        <Fact label="Agents changed next turn" value={list(preview.nextTurnAgentIds)} />
        <Fact label="Policy" value={preview.policyVersion} code />
        <Fact label="Event position" value={preview.eventPosition} code />
        <Fact label="Action hash" value={preview.actionHash} code />
      </dl>
      {preview.extendsBeyondViewerAuthority && (
        <p className="memory-preview__authority" role="status">
          The invalidation radius extends beyond what you are authorized to inspect. No smaller total is substituted.
        </p>
      )}
      {pending ? (
        <p className="memory-preview__pending" role="status" aria-live="polite">
          Waiting for the committed projection…
        </p>
      ) : onCommit !== undefined ? (
        <button type="button" className="memory-preview__commit" onClick={onCommit}>
          Commit {verbLabel(preview.verb)}
        </button>
      ) : null}
    </section>
  );
}

/** Render one provenance field with optional code styling. */
function Fact({ label, value, code = false }: { readonly label: string; readonly value: string; readonly code?: boolean }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{code ? <code>{value}</code> : value}</dd>
    </div>
  );
}

/** Format supplied identifiers or show None for an empty projected list. */
function list(values: readonly string[]): string {
  return values.length === 0 ? "None" : values.join(", ");
}

/** Turn camel-case curation verbs into readable button labels. */
function verbLabel(verb: MemoryCurationVerb): string {
  return verb.replace(/([a-z])([A-Z])/gu, "$1 $2");
}

/** Name the record’s observed, agent-authored or human-authored origin. */
function originLabel(origin: MemoryInspectorItem["origin"]): string {
  if (origin === "orchestraObserved") return "Seen by Orchestra";
  if (origin === "agentRecorded") return "Saved by an agent";
  return "Saved by you";
}
