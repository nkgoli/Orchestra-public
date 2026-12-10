/** ADR-315 diagram fixtures for app tests: a scripted diagram port and views as the service reads them, with no service or network. */

import type { ProjectDiagramSummary, ProjectDiagramView, ProjectDiagramsPort } from "../../app/src/core/project-diagrams.js";

/** Deterministic UI fake: records reads and removals; scripted views, failures and refusals. */
export class FakeProjectDiagrams implements ProjectDiagramsPort {
  /** Each read, with the earlier revision asked for when there was one. */
  readonly reads: { readonly projectId: string; readonly name: string; readonly revision?: number }[] = [];
  readonly removals: { readonly projectId: string; readonly name: string; readonly expectedRevision: number; readonly idempotencyKey: string }[] = [];
  /** A removal's refusal code, if it should be refused. */
  removalRefusal?: string;
  /** A read that should fail, by diagram name. */
  readonly failing = new Set<string>();
  /** Holds reads until it settles, so a test can look at the tab while a diagram loads. */
  hold?: Promise<unknown>;

  /** Retain the views by name, and earlier revisions as `<name>@<revision>`; a test may replace one to stand for a newer revision. */
  constructor(readonly views: Map<string, ProjectDiagramView> = new Map()) {}

  /** Return the scripted view, at its latest or an earlier revision, or fail as a missing or unreadable diagram does. */
  async read(projectId: string, name: string, signal: AbortSignal, revision?: number): Promise<ProjectDiagramView> {
    this.reads.push({ projectId, name, ...(revision === undefined ? {} : { revision }) });
    if (this.hold !== undefined) await this.hold;
    if (signal.aborted) throw new Error("ABORTED");
    if (this.failing.has(name)) throw new Error("PROJECT_DIAGRAM_REFUSED");
    const view = this.views.get(revision === undefined ? name : `${name}@${revision}`);
    if (view === undefined) throw new Error("DIAGRAM_NOT_FOUND");
    return structuredClone(view);
  }

  /** Record the removal, then accept it or refuse it with the scripted code. */
  async remove(projectId: string, name: string, expectedRevision: number, idempotencyKey: string): Promise<number> {
    this.removals.push({ projectId, name, expectedRevision, idempotencyKey });
    if (this.removalRefusal !== undefined) throw new Error(this.removalRefusal);
    return expectedRevision + 1;
  }
}

const saved = { savedAt: "2026-09-29T10:00:00.000Z", savedBy: "agent" as const };

/** A sign-in flow: a decision with a side answer, a retry loop back up, and a step that points at code. */
export function signInFlowView(overrides: Partial<ProjectDiagramView> = {}): ProjectDiagramView {
  return {
    name: "sign-in", revision: 1, kind: "flowchart", title: "Sign-in flow", summary: "How a returning user signs in.", ...saved,
    nodes: [
      { id: "open", label: "User opens the app", shape: "start" },
      { id: "form", label: "Enters email and password", shape: "input" },
      { id: "check", label: "The service checks the password", ref: { path: "service/src/auth/sign-in.ts", line: 42 } },
      { id: "valid", label: "Password correct?", shape: "decision" },
      { id: "error", label: "Shows an error", tone: "danger" },
      { id: "home", label: "Home screen", shape: "end", tone: "positive" },
    ],
    edges: [
      { from: "open", to: "form" },
      { from: "form", to: "check" },
      { from: "check", to: "valid" },
      { from: "valid", to: "home", label: "Yes" },
      { from: "valid", to: "error", label: "No" },
      { from: "error", to: "form", label: "Try again" },
    ],
    ...overrides,
  };
}

/** A release's ideas around one topic, with branches on both sides. */
export function releaseIdeasView(overrides: Partial<ProjectDiagramView> = {}): ProjectDiagramView {
  return {
    name: "release-ideas", revision: 1, kind: "mindmap", title: "Release ideas", ...saved,
    nodes: [
      { id: "release", label: "Next release" },
      { id: "speed", label: "Speed" },
      { id: "cache", label: "Cache results" },
      { id: "lazy", label: "Load screens lazily" },
      { id: "sharing", label: "Sharing" },
      { id: "links", label: "Share links", tone: "info" },
      { id: "export", label: "Export" },
      { id: "pdf", label: "PDF export" },
    ],
    edges: [
      { from: "release", to: "speed" },
      { from: "speed", to: "cache" },
      { from: "speed", to: "lazy" },
      { from: "release", to: "sharing" },
      { from: "sharing", to: "links" },
      { from: "release", to: "export" },
      { from: "export", to: "pdf" },
    ],
    ...overrides,
  };
}

/** A small platform in three colored groups, with a store, a queue, an outside API and a dashed, labeled flow. */
export function platformArchitectureView(overrides: Partial<ProjectDiagramView> = {}): ProjectDiagramView {
  return {
    name: "platform", revision: 1, kind: "architecture", title: "Platform architecture", ...saved,
    nodes: [
      { id: "web", label: "Web app", shape: "client", group: "Clients" },
      { id: "gateway", label: "API gateway", group: "Edge" },
      { id: "core", label: "Core API", group: "Services", ref: { path: "service/src/transport/server.ts" } },
      { id: "events", label: "Event bus", shape: "queue", group: "Data" },
      { id: "postgres", label: "PostgreSQL", shape: "database", group: "Data" },
      { id: "llm", label: "LLM API", shape: "external" },
    ],
    edges: [
      { from: "web", to: "gateway" },
      { from: "gateway", to: "core" },
      { from: "core", to: "postgres" },
      { from: "core", to: "events", label: "publishes", style: "dashed" },
      { from: "core", to: "llm", label: "prompts", tone: "info" },
    ],
    ...overrides,
  };
}

/** A card payment: messages in order, a dashed reply, an approval in green and a step the terminal takes on its own. */
export function paymentSequenceView(overrides: Partial<ProjectDiagramView> = {}): ProjectDiagramView {
  return {
    name: "card-payment", revision: 1, kind: "sequence", title: "Card payment", ...saved,
    nodes: [
      { id: "shopper", label: "Shopper", shape: "person" },
      { id: "pos", label: "POS terminal", shape: "client" },
      { id: "card-auth", label: "Card auth service", shape: "external" },
    ],
    edges: [
      { from: "shopper", to: "pos", label: "Taps the card" },
      { from: "pos", to: "card-auth", label: "Authorization request" },
      { from: "card-auth", to: "pos", label: "Approved", style: "dashed", tone: "positive" },
      { from: "pos", to: "pos", label: "Prints the receipt" },
      { from: "pos", to: "shopper", label: "Receipt", style: "dashed" },
    ],
    ...overrides,
  };
}

/** The list entry the cockpit projects for a view. */
export function diagramSummary(view: ProjectDiagramView): ProjectDiagramSummary {
  return { name: view.name, kind: view.kind, title: view.title, revision: view.revision, savedAt: view.savedAt, savedBy: view.savedBy };
}
