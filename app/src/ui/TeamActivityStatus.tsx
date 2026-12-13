/** UI-120/121/162, ADR-162: bounded display cursor over service-ordered observations. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TeamActivityEntry, TeamActivityProjection } from "../core/agent-activity.js";

interface Presentation {
  readonly activeId: string | undefined;
  readonly dismissed: readonly string[];
}

/** Start with current working activity and dismiss older terminal observations so remounting does not replay them. */
function baseline(entries: readonly TeamActivityEntry[]): Presentation {
  return {
    activeId: entries.find((entry) => entry.status === "working")?.activityId,
    dismissed: entries.filter((entry) => entry.status !== "working").map((entry) => entry.activityId),
  };
}

const NO_ENTRIES: readonly TeamActivityEntry[] = [];

/** Rotate a bounded service activity window for readability, pausing on focus, hover, hidden views or suspended projects. */
export function TeamActivityStatus({
  projectId,
  projection,
  agentWithOwnLine,
  enabled = true,
  visible = true,
  suspended = false,
  onSelectAgent,
}: {
  readonly projectId: string;
  readonly projection: TeamActivityProjection | undefined;
  /** Keep this agent off the team line while its own progress or hold is visible. */
  readonly agentWithOwnLine?: string;
  readonly enabled?: boolean;
  readonly visible?: boolean;
  readonly suspended?: boolean;
  readonly onSelectAgent?: (agentId: string) => void;
}) {
  const windowEntries = projection?.projectId === projectId ? projection.entries : NO_ENTRIES;
  const entries = useMemo(() => agentWithOwnLine === undefined ? windowEntries
    : windowEntries.filter((entry) => entry.agentId !== agentWithOwnLine), [windowEntries, agentWithOwnLine]);
  const [documentVisible, setDocumentVisible] = useState(() => document.visibilityState !== "hidden");
  const available = enabled && visible && documentVisible && !suspended;
  const [presentation, setPresentation] = useState(() => baseline(entries));
  const [announcement, setAnnouncement] = useState("");
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const lane = useRef<HTMLDivElement>(null);
  const announced = useRef(new Map<string, TeamActivityEntry["status"]>());
  const scope = useRef(projectId);
  const hadProjection = useRef(false);
  const latest = useRef({ entries, available, projectId, paused: focused || hovered });
  latest.current = { entries, available, projectId, paused: focused || hovered };

  useEffect(() => {

    /** Follow document visibility solely to pause presentation; this does not change project lifecycle. */
    const changed = () => setDocumentVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", changed);

    return () => document.removeEventListener("visibilitychange", changed);
  }, []);

  useLayoutEffect(() => {
    const changedProject = scope.current !== projectId;
    const firstProjection = !hadProjection.current;
    hadProjection.current = projection?.projectId === projectId;
    scope.current = projectId;
    if (changedProject) announced.current.clear();
    // Nothing is retained outside the bounded current service window. Absence is
    // not completion, and hidden/disabled views do not accumulate terminal replay.
    for (const id of announced.current.keys()) {
      if (!windowEntries.some((entry) => entry.activityId === id)) announced.current.delete(id);
    }

    setPresentation((previous) => {
      const current = changedProject || firstProjection || !available ? baseline(entries) : previous;
      // A tool outcome already present while the Agent has its own line must not replay when that
      // line closes. A working tool may still report a new outcome in the first idle snapshot.
      const dismissed = windowEntries.filter((entry) => current.dismissed.includes(entry.activityId) ||
        (entry.agentId === agentWithOwnLine && entry.kind === "tool" && entry.status !== "working"))
        .map((entry) => entry.activityId);
      const activeId = entries.some((entry) => entry.activityId === current.activeId && !dismissed.includes(entry.activityId))
        ? current.activeId
        : entries.find((entry) => !dismissed.includes(entry.activityId))?.activityId;
      return activeId === previous.activeId && dismissed.length === previous.dismissed.length &&
        dismissed.every((id, index) => id === previous.dismissed[index]) ? previous : { activeId, dismissed };
    });
  }, [entries, windowEntries, agentWithOwnLine, available, projectId, projection?.projectId]);

  const active = available && scope.current === projectId
    ? entries.find((entry) => entry.activityId === presentation.activeId)
    : undefined;

  useLayoutEffect(() => {
    // Removing a focused node need not emit blur. Only actual focus within the
    // current lane can pause its successor; status updates retain the same node.
    if (focused && !lane.current?.contains(document.activeElement)) setFocused(false);
  }, [active?.activityId, focused, onSelectAgent, projectId]);
  const hasNext = entries.some((entry) => entry.activityId !== active?.activityId && !presentation.dismissed.includes(entry.activityId));
  const dwell = active === undefined ? undefined : active.status !== "working" ? 4_000 : hasNext ? 5_000 : undefined;

  useEffect(() => {
    if (active === undefined || dwell === undefined || focused || hovered) return;
    const activityId = active.activityId;
    const status = active.status;
    const timer = window.setTimeout(() => {

      setPresentation((previous) => {
        const current = latest.current;
        if (!current.available || current.paused || current.projectId !== projectId || previous.activeId !== activityId) return previous;
        const index = current.entries.findIndex((entry) => entry.activityId === previous.activeId);
        const observed = current.entries[index];
        if (observed === undefined || observed.status !== status) return previous;
        // A queued/visible working operation always uses its latest projected
        // outcome. Expiry never turns a missing or working operation into success.
        const dismissed = observed.status === "working" ? previous.dismissed : [...previous.dismissed, observed.activityId];
        const following = [...current.entries.slice(index + 1), ...current.entries.slice(0, index + 1)];
        return { activeId: following.find((entry) => !dismissed.includes(entry.activityId))?.activityId, dismissed };
      });
    }, dwell);

    return () => window.clearTimeout(timer);
    // Identical snapshots and label updates do not restart the readable dwell.
  }, [active?.activityId, active?.status, dwell, focused, hovered, projectId]);

  useEffect(() => {
    if (active === undefined || announced.current.get(active.activityId) === active.status) {
      setAnnouncement("");
      return;
    }
    announced.current.set(active.activityId, active.status);
    setAnnouncement(`${active.agentName}: ${active.label}`);
  }, [active?.activityId, active?.status]);

  return <div ref={lane} className="team-activity-status" hidden={!available || active === undefined} aria-label="Recent team activity"
    onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
    onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}>
    {active !== undefined && <div key={active.activityId}
      className={`team-activity-status__item team-activity-status__item--${active.status}`}
      data-activity-id={active.activityId} aria-live="off">
      <span className="team-activity-status__indicator" aria-hidden="true" />
      {onSelectAgent === undefined
        ? <strong className="team-activity-status__agent">{active.agentName}</strong>
        : <button type="button" className="team-activity-status__agent" title={`Open ${active.agentName} live output`}
          onClick={() => onSelectAgent(active.agentId)}>{active.agentName}</button>}
      <span className="team-activity-status__label" title={active.label}>{active.label}</span>
    </div>}
    <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</span>
  </div>;
}
