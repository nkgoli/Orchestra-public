/** Render named canvas facts with their projection boundary and explicit links to authoritative records. */

import type {
  CanvasAction,
  CanvasOccupancy,
  CanvasProjection,
} from "../core/canvas.js";

export interface ContextualCanvasProps {
  readonly projection: CanvasProjection;
  readonly occupancy: Exclude<CanvasOccupancy, "hidden">;
  readonly pinned: boolean;
  readonly onPinnedChange: (pinned: boolean) => void;
  readonly onOccupancyChange: (occupancy: CanvasOccupancy) => void;
  readonly onAction: (action: CanvasAction) => void;
  readonly onOpenCoordinate: (coordinate: string) => void;
}

/** UI-150–154/UI-156/UI-159: pure renderer for a named server projection. */
export function ContextualCanvas({
  projection,
  occupancy,
  pinned,
  onPinnedChange,
  onOccupancyChange,
  onAction,
  onOpenCoordinate,
}: ContextualCanvasProps) {
  const { envelope, proposal } = projection;
  const title = envelope.viewKind === "vision"
    ? "Project vision"
    : envelope.viewKind === "blueprint"
      ? "Plan blueprint"
      : envelope.projectionName;
  return (
    <section
      className={`canvas canvas--${occupancy}`}
      data-view-kind={envelope.viewKind}
      aria-label={title}
    >
      <header className="canvas__header">
        <div>
          <span className="eyebrow">{envelope.projectionName}</span>
          <h2>{title}</h2>
          <p className="canvas__boundary">
            As of <code>{envelope.asOf}</code> · <code>{envelope.snapshotGeneration}</code> · generation {envelope.projectionGeneration}
          </p>
        </div>
        <div className="canvas__toolbar" aria-label="Canvas presentation">
          <button
            type="button"
            aria-pressed={pinned}
            onClick={() => onPinnedChange(!pinned)}
          >
            {pinned ? "Pinned" : "Pin"}
          </button>
          <button
            type="button"
            aria-pressed={occupancy === "compact"}
            onClick={() => onOccupancyChange("compact")}
          >
            Compact
          </button>
          <button
            type="button"
            aria-pressed={occupancy === "expanded"}
            onClick={() => onOccupancyChange("expanded")}
          >
            Expanded
          </button>
          <button type="button" onClick={() => onOccupancyChange("hidden")}>Hide</button>
        </div>
      </header>

      {proposal !== undefined && (
        <p className="canvas__introduction">{proposal.introduction}</p>
      )}

      <div className="canvas__groups">
        {envelope.viewModel.groups.map((group) => (
          <section className="canvas__group" key={group.groupId}>
            <h3>{group.label}</h3>
            <ol>
              {group.facts.map((fact) => {
                const action = fact.actionId === undefined
                  ? undefined
                  : envelope.actions.find(({ actionId }) => actionId === fact.actionId);
                return (
                  <li className={`canvas-fact canvas-fact--${fact.state}`} key={fact.factId}>
                    <span className="canvas-fact__marker" aria-hidden="true">●</span>
                    <span>
                      <strong>{fact.label}</strong>
                      <span className="canvas-fact__state">{fact.stateLabel}</span>
                      {fact.detail !== undefined && (
                        <span className="canvas-fact__detail">{fact.detail}</span>
                      )}
                      <span className="canvas-fact__coordinates">
                        {fact.sourceCoordinates.map((coordinate) => (
                          <button type="button" key={coordinate} onClick={() => onOpenCoordinate(coordinate)}>
                            {coordinate}
                          </button>
                        ))}
                        {fact.evidenceCoordinates.map((coordinate) => (
                          <button type="button" key={coordinate} onClick={() => onOpenCoordinate(coordinate)}>
                            Evidence · {coordinate}
                          </button>
                        ))}
                      </span>
                      {action !== undefined && (
                        <button className="canvas-fact__action" type="button" onClick={() => onAction(action)}>
                          Open record
                        </button>
                      )}
                    </span>
                  </li>
                );
              })}
            </ol>
          </section>
        ))}
      </div>
    </section>
  );
}
