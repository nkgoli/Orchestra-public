/**
 * The plan diagram says where things stand with icons, not sentences. These glyphs are decorative; the words
 * stay in tooltips and accessible text.
 */

import type { ReactNode } from "react";
import type { WorkPlanNode, WorkPlanPhase } from "../core/project-plan.js";

/** One 14-pixel line icon drawn in the current text color. */
function Glyph({ children, className }: { readonly children: ReactNode; readonly className: string }) {
  return (
    <svg className={className} width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {children}
    </svg>
  );
}

/** A phase's status: running, waiting for your approval, done, next, or later behind the ones before it. */
export function PhaseStateGlyph({ status }: { readonly status: WorkPlanPhase["status"] }) {
  const className = "planning-flow__state";
  switch (status) {
    case "done":
      return <Glyph className={className}><circle cx="8" cy="8" r="6.2" /><path d="M5.2 8.2l1.9 1.9 3.8-4" /></Glyph>;
    case "active":
      return <Glyph className={className}><circle cx="8" cy="8" r="6.2" /><circle cx="8" cy="8" r="2.6" fill="currentColor" stroke="none" /></Glyph>;
    case "inReview":
      return <Glyph className={className}><path d="M4.5 2.5h7M4.5 13.5h7M5.2 2.5c0 3 5.6 3.2 5.6 5.5S5.2 10.5 5.2 13.5M10.8 2.5c0 1.4-1.2 2.2-2.8 3" /></Glyph>;
    case "next":
      return <Glyph className={className}><circle cx="8" cy="8" r="6.2" /><path d="M6.8 5.4L9.6 8l-2.8 2.6" /></Glyph>;
    case "later":
      return <Glyph className={className}><rect x="3.5" y="7" width="9" height="6.5" rx="1.5" /><path d="M5.5 7V5.2a2.5 2.5 0 015 0V7" /></Glyph>;
  }
}

/** Who owns a task: you, the Agent, or the team. */
export function OwnerGlyph({ owner }: { readonly owner: WorkPlanNode["owner"] }) {
  const className = "planning-node__owner-glyph";
  if (owner === "you") return <Glyph className={className}><circle cx="8" cy="5.4" r="2.6" /><path d="M3 13.5c.6-2.6 2.6-4 5-4s4.4 1.4 5 4" /></Glyph>;
  if (owner === "agent") {
    return <Glyph className={className}><path d="M8 2.2l1.4 3.6 3.6 1.4-3.6 1.4L8 12.2 6.6 8.6 3 7.2l3.6-1.4z" /><path d="M12.6 11.4l.5 1.3 1.3.5-1.3.5-.5 1.3-.5-1.3-1.3-.5 1.3-.5z" /></Glyph>;
  }
  return <Glyph className={className}><circle cx="6" cy="5.6" r="2.2" /><path d="M2 13.4c.4-2.2 2-3.4 4-3.4s3.6 1.2 4 3.4" /><path d="M10.4 3.6a2.2 2.2 0 010 4.2M11.6 10.2c1.3.4 2.2 1.5 2.4 3.2" /></Glyph>;
}

/** The conversation with the Agent, for the dock's toggle. */
export function ChatGlyph() {
  return <Glyph className="plan-workspace__dock-glyph"><path d="M3 4.5A2 2 0 015 2.5h6a2 2 0 012 2v4.5a2 2 0 01-2 2H7.5L4.5 13.5v-2.5H5a2 2 0 01-2-2z" /></Glyph>;
}

/** How to edit the plan in place, for its hint. */
export function InfoGlyph() {
  return <Glyph className="planning-board__hint-glyph"><circle cx="8" cy="8" r="6.2" /><path d="M8 7.3v3.6M8 5.1v.1" /></Glyph>;
}

/** Removing a diagram, for its button. */
export function TrashGlyph() {
  return <Glyph className="project-diagrams__glyph"><path d="M3 4.5h10M6.5 4.5V3a1 1 0 011-1h1a1 1 0 011 1v1.5M4.5 4.5l.6 8.6a1 1 0 001 .9h3.8a1 1 0 001-.9l.6-8.6M6.8 7v4.5M9.2 7v4.5" /></Glyph>;
}

/** A diagram node that points to a project file, which opens in Code mode. */
export function CodeGlyph() {
  return <Glyph className="diagram-node__code"><path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5" /></Glyph>;
}

/** A flowchart, for its empty tab. */
export function FlowchartGlyph() {
  return <Glyph className="project-diagrams__empty-glyph"><rect x="5" y="1.5" width="6" height="3.5" rx="1" /><path d="M8 5v2.2M8 7.2l3 1.8-3 1.8-3-1.8zM8 10.8v1.7" /><rect x="5" y="12.5" width="6" height="2" rx="1" /></Glyph>;
}

/** An architecture, for its empty tab: a client, a service and a store, connected. */
export function ArchitectureGlyph() {
  return (
    <Glyph className="project-diagrams__empty-glyph">
      <rect x="1.2" y="6" width="4" height="4" rx="1" /><rect x="6.4" y="2.2" width="4" height="4" rx="1" /><rect x="6.4" y="9.8" width="4" height="4" rx="1" />
      <path d="M5.2 8h.6v-3.8h.6M5.8 8v3.8h.6M10.4 4.2h1.4M10.4 11.8h1.4" />
      <path d="M11.8 2.9c0-.6 1-.9 1.5-.9s1.5.3 1.5.9v2.6c0 .6-1 .9-1.5.9s-1.5-.3-1.5-.9zM11.8 2.9c0 .6 1 .9 1.5.9s1.5-.3 1.5-.9" />
      <rect x="11.8" y="10.2" width="3" height="3.2" rx="0.8" />
    </Glyph>
  );
}

/** A sequence, for its empty tab: two lifelines and the messages between them. */
export function SequenceGlyph() {
  return (
    <Glyph className="project-diagrams__empty-glyph">
      <rect x="1.2" y="1.2" width="4.6" height="3" rx="0.8" /><rect x="10.2" y="1.2" width="4.6" height="3" rx="0.8" />
      <path d="M3.5 4.2v10.6M12.5 4.2v10.6M4.4 7.2h6.4M9.2 6l1.6 1.2-1.6 1.2M11.6 11.2H5.2M6.8 10l-1.6 1.2 1.6 1.2" />
    </Glyph>
  );
}

/** What an architecture's component or a sequence's participant is: a person, a client, a store, a queue, an outside system or a service. */
export function PartGlyph({ shape }: { readonly shape: "service" | "client" | "database" | "queue" | "external" | "person" | "note" }) {
  const className = "diagram-node__glyph";
  switch (shape) {
    case "person":
      return <Glyph className={className}><circle cx="8" cy="5.2" r="2.6" /><path d="M3 13.6c.6-2.6 2.6-4.1 5-4.1s4.4 1.5 5 4.1" /></Glyph>;
    case "client":
      return <Glyph className={className}><rect x="2" y="2.8" width="12" height="8.4" rx="1.4" /><path d="M5.5 13.6h5M8 11.2v2.4" /></Glyph>;
    case "database":
      return <Glyph className={className}><ellipse cx="8" cy="4" rx="5" ry="2" /><path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.2 2 5 2s5-.9 5-2" /></Glyph>;
    case "queue":
      return <Glyph className={className}><rect x="1.8" y="4.5" width="12.4" height="7" rx="3.5" /><path d="M5.5 4.5v7M8 4.5v7M10.5 4.5v7" /></Glyph>;
    case "external":
      return <Glyph className={className}><circle cx="8" cy="8" r="6" /><path d="M2 8h12M8 2c1.8 1.7 2.6 3.7 2.6 6S9.8 12.3 8 14M8 2C6.2 3.7 5.4 5.7 5.4 8s.8 4.3 2.6 6" /></Glyph>;
    default:
      return <Glyph className={className}><rect x="2.2" y="2.4" width="11.6" height="4.6" rx="1.2" /><rect x="2.2" y="9" width="11.6" height="4.6" rx="1.2" /><path d="M4.8 4.7h.1M4.8 11.3h.1" /></Glyph>;
  }
}

/** A mind map, for its empty tab. */
export function MindmapGlyph() {
  return (
    <Glyph className="project-diagrams__empty-glyph">
      <rect x="5.2" y="6.4" width="5.6" height="3.2" rx="1.6" />
      <path d="M10.8 8c1.2 0 1.4-3.6 2.8-3.6M10.8 8c1.2 0 1.4 3.6 2.8 3.6M5.2 8C4 8 3.8 4.4 2.4 4.4M5.2 8C4 8 3.8 11.6 2.4 11.6" />
      <circle cx="14" cy="4.4" r="0.9" fill="currentColor" stroke="none" /><circle cx="14" cy="11.6" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="2" cy="4.4" r="0.9" fill="currentColor" stroke="none" /><circle cx="2" cy="11.6" r="0.9" fill="currentColor" stroke="none" />
    </Glyph>
  );
}
