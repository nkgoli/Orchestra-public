/** Show bounded service activity facts with optional detail disclosure. Provider narration and elapsed wall time in the browser cannot establish progress or completion. */
import { useState } from "react";
import type {
  ObservedActivityDetail,
  ObservedActivityStage,
  ProvisionalActivity,
} from "../core/chat-activity.js";

/** An actor label and service-sequenced provisional activity observations. */
export interface ObservedActivityCapsuleProps {
  readonly actorName: string;
  readonly activities: readonly ProvisionalActivity[];
}

/**
 * UI-157/ADR-075 §7: a compact, expandable account of observed work. This
 * component intentionally has no clock, prompt, token, terminal, or model-text
 * input. It can only render the bounded lifecycle facts carried by the service.
 */
export function ObservedActivityCapsule({
  actorName,
  activities,
}: ObservedActivityCapsuleProps) {
  const [expanded, setExpanded] = useState(false);
  const active = latestActivity(activities);

  if (active === undefined) {
    return null;
  }

  const detail = active.observed;
  return (
    <section
      className="observed-activity-capsule"
      aria-label={`${actorName} observed activity`}
      aria-live="polite"
    >
      <button
        type="button"
        className="observed-activity-capsule__summary"
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
      >
        <ActivityDots />
        <span>{activityLabel(actorName, active)}</span>
        <span className="observed-activity-capsule__chevron" aria-hidden="true">
          {expanded ? "−" : "+"}
        </span>
      </button>
      {expanded && (
        <div className="observed-activity-capsule__details">
          <p>Observed activity</p>
          <dl>
            <ActivityFact label="Stage" value={stageLabel(detail?.stage)} />
            {detail?.elapsedMs !== undefined && (
              <ActivityFact
                label="Elapsed"
                value={formatObservedDuration(detail.elapsedMs)}
              />
            )}
            {detail?.workItemId !== undefined && (
              <ActivityFact label="Work item" value={detail.workItemId} />
            )}
            {detail?.commandCategory !== undefined && (
              <ActivityFact
                label="Command"
                value={commandCategoryLabel(detail.commandCategory)}
              />
            )}
            {detail?.checkName !== undefined && (
              <ActivityFact label="Check" value={detail.checkName} />
            )}
            {detail?.diagnosticId !== undefined && (
              <ActivityFact
                label="Diagnostic ID"
                value={detail.diagnosticId}
                code
              />
            )}
          </dl>
          <small>Lifecycle facts only. Private model reasoning is never shown.</small>
        </div>
      )}
    </section>
  );
}

/** Render decorative activity dots without adding duplicate accessible status text. */
function ActivityDots() {
  return (
    <span className="observed-activity-capsule__dots" aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}

/** Render one labelled lifecycle fact, using code styling only for explicit coordinates. */
function ActivityFact({
  label,
  value,
  code = false,
}: {
  readonly label: string;
  readonly value: string;
  readonly code?: boolean;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{code ? <code>{value}</code> : value}</dd>
    </div>
  );
}

/** Select the greatest service sequence from the supplied observations without synthesizing a timestamp. */
export function latestActivity(
  activities: readonly ProvisionalActivity[],
): ProvisionalActivity | undefined {
  let latest: ProvisionalActivity | undefined;
  for (const activity of activities) {
    if (latest === undefined || activity.sequence > latest.sequence) {
      latest = activity;
    }
  }
  return latest;
}

/** Describe the observed stage and optional work coordinates, giving interruption precedence over ordinary progress wording. */
export function activityLabel(
  actorName: string,
  activity: ProvisionalActivity,
): string {
  if (activity.status === "interrupted") {
    return `${actorName}'s activity was interrupted`;
  }
  const detail = activity.observed;
  switch (detail?.stage) {
    case "working":
      return detail.workItemId === undefined
        ? `${actorName} is working`
        : `${actorName} is working on ${detail.workItemId}`;
    case "runningCommand":
      return detail.commandCategory === undefined
        ? `${actorName} is running a command`
        : `${actorName} is running a ${commandCategoryLabel(detail.commandCategory).toLowerCase()} command`;
    case "checking":
      return detail.checkName === undefined
        ? "Verification is running"
        : `Verification is running: ${detail.checkName}`;
    case "startingPreview":
      return "The delivery preview is starting";
    case "preparingResponse":
    default:
      return `${actorName} is preparing a response`;
  }
}

/** Provide a stable human label for each service stage, with preparing-response wording for an absent stage. */
function stageLabel(stage: ObservedActivityStage | undefined): string {
  switch (stage) {
    case "working":
      return "Working";
    case "runningCommand":
      return "Running command";
    case "checking":
      return "Running verification";
    case "startingPreview":
      return "Starting delivery preview";
    case "preparingResponse":
    default:
      return "Preparing response";
  }
}

/** Humanize the bounded command category without displaying command content. */
function commandCategoryLabel(
  category: NonNullable<ObservedActivityDetail["commandCategory"]>,
): string {
  switch (category) {
    case "versionControl":
      return "Version control";
    default:
      return category.charAt(0).toUpperCase() + category.slice(1);
  }
}

/** Format the service-supplied elapsed duration in minutes and seconds without advancing a local timer. */
export function formatObservedDuration(elapsedMs: number): string {
  const totalSeconds = Math.floor(elapsedMs / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes === 0 ? `${seconds}s` : `${minutes}m ${seconds}s`;
}
