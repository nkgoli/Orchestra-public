/**
 * Deterministic diagram fixtures (ADR-315): a user-flow flowchart with decisions and loops, a
 * mind map of product ideas, a flowchart that explains code, a platform's architecture in
 * colored groups, and a card payment as a sequence of messages.
 */

/** Diagram documents for domain, service, tool and view tests. */
export class FakeProjectDiagramFactory {
  /** A bug report's user flow: the happy path, an attachment failure and invalid fields, both looping back. */
  bugReportFlow(overrides = {}) {
    return {
      kind: "flowchart",
      title: "Bug report flow",
      summary: "Happy path, plus an attachment failure and form validation errors.",
      nodes: [
        { id: "found", label: "User finds a bug", shape: "start" },
        { id: "open-form", label: "Opens the bug report form" },
        { id: "details", label: "Fills in title, description and steps", shape: "input" },
        { id: "attach", label: "Attaches a screenshot" },
        { id: "uploaded", label: "Attachment uploaded?", shape: "decision" },
        { id: "upload-error", label: "Attachment failed", tone: "danger" },
        { id: "retry", label: "Retry the attachment?", shape: "decision" },
        { id: "review", label: "Reviews the summary" },
        { id: "submit", label: "Submits the report" },
        { id: "valid", label: "Form valid?", shape: "decision" },
        { id: "invalid", label: "Invalid fields highlighted", tone: "danger" },
        { id: "fix", label: "Fixes the fields" },
        { id: "sent", label: "Report sent to the server" },
        { id: "confirmed", label: "Ticket ID shown", shape: "end", tone: "positive" },
      ],
      edges: [
        { from: "found", to: "open-form" },
        { from: "open-form", to: "details" },
        { from: "details", to: "attach" },
        { from: "attach", to: "uploaded" },
        { from: "uploaded", to: "review", label: "Yes" },
        { from: "uploaded", to: "upload-error", label: "No" },
        { from: "upload-error", to: "retry" },
        { from: "retry", to: "attach", label: "Yes" },
        { from: "retry", to: "review", label: "No, skip" },
        { from: "review", to: "submit" },
        { from: "submit", to: "valid" },
        { from: "valid", to: "sent", label: "Pass" },
        { from: "valid", to: "invalid", label: "Fail" },
        { from: "invalid", to: "fix" },
        { from: "fix", to: "submit" },
        { from: "sent", to: "confirmed" },
      ],
      ...structuredClone(overrides),
    };
  }

  /** Product ideas around one topic, two and three levels deep. */
  productIdeasMap(overrides = {}) {
    const branches = {
      personal: ["Automated task creation", "Recurring task templates", "Workflow rules", "Smart suggestions"],
      collaboration: ["Real-time co-editing", "Task mentions", "Shared whiteboards"],
      data: ["Project health dashboard", "Personal productivity heatmap"],
      integrate: ["Calendar sync", "CRM integration", "Email integration"],
    };
    const nodes = [{ id: "ideas", label: "Product ideas" }];
    const edges = [];
    for (const [branch, ideas] of Object.entries(branches)) {
      nodes.push({ id: branch, label: branch === "integrate" ? "Integrate" : branch[0].toUpperCase() + branch.slice(1) });
      edges.push({ from: "ideas", to: branch });
      ideas.forEach((label, index) => {
        nodes.push({ id: `${branch}-${index + 1}`, label });
        edges.push({ from: branch, to: `${branch}-${index + 1}` });
      });
    }
    nodes.push({ id: "time-tracking", label: "Time tracking" }, { id: "chat-tools", label: "Chat tools", tone: "info" });
    edges.push({ from: "integrate-1", to: "time-tracking" }, { from: "integrate-1", to: "chat-tools" });
    return { kind: "mindmap", title: "Product ideas", nodes, edges, ...structuredClone(overrides) };
  }

  /** How a request reaches the service, each step pointing at the code that does it. */
  requestFlow(overrides = {}) {
    return {
      kind: "flowchart",
      title: "How a plan edit reaches the Agent",
      nodes: [
        { id: "click", label: "You rename a phase", shape: "start" },
        { id: "client", label: "The app posts the typed edit", ref: { path: "app/src/client/plan-review.ts", line: 40 } },
        { id: "route", label: "The route checks the session", ref: { path: "service/src/transport/project-plan-routes.ts" } },
        { id: "domain", label: "The plan validates the edit", ref: { path: "service/src/domain/project-plan.ts", line: 690 } },
        { id: "valid", label: "Valid?", shape: "decision" },
        { id: "refused", label: "Refused with a code", shape: "end", tone: "danger" },
        { id: "posted", label: "Posted as your message", shape: "end", tone: "positive" },
      ],
      edges: [
        { from: "click", to: "client" },
        { from: "client", to: "route" },
        { from: "route", to: "domain" },
        { from: "domain", to: "valid" },
        { from: "valid", to: "posted", label: "Yes" },
        { from: "valid", to: "refused", label: "No" },
      ],
      ...structuredClone(overrides),
    };
  }

  /** A platform's clients, edge, services and stores, each group in its own color, with a note and an outside API. */
  platformArchitecture(overrides = {}) {
    return {
      kind: "architecture",
      title: "Platform architecture",
      summary: "Clients reach the services through the gateway; each service keeps its own data.",
      nodes: [
        { id: "web", label: "Web app", shape: "client", group: "Clients" },
        { id: "mobile", label: "Mobile SDK", shape: "client", group: "Clients" },
        { id: "cli", label: "CLI and API clients", shape: "client", group: "Clients" },
        { id: "cdn", label: "CDN and edge network", group: "Edge" },
        { id: "gateway", label: "API gateway", group: "Edge" },
        { id: "core", label: "Core API", group: "Services", ref: { path: "service/src/transport/server.ts" } },
        { id: "auth", label: "Auth service", group: "Services" },
        { id: "sync", label: "Real-time sync", group: "Services" },
        { id: "ai", label: "AI orchestration", group: "Services" },
        { id: "events", label: "Event bus", shape: "queue", group: "Data" },
        { id: "postgres", label: "PostgreSQL", shape: "database", group: "Data" },
        { id: "vectors", label: "Vector DB", shape: "database", group: "Data" },
        { id: "llm", label: "LLM API", shape: "external" },
        { id: "agent", label: "AI agent", shape: "person" },
        { id: "search-note", label: "Two search indexes: full text and semantic", shape: "note" },
      ],
      edges: [
        { from: "web", to: "cdn" },
        { from: "mobile", to: "gateway" },
        { from: "cli", to: "gateway" },
        { from: "cdn", to: "gateway" },
        { from: "gateway", to: "core" },
        { from: "gateway", to: "auth" },
        { from: "core", to: "sync" },
        { from: "core", to: "ai" },
        { from: "core", to: "postgres" },
        { from: "sync", to: "events", label: "publishes", style: "dashed" },
        { from: "ai", to: "vectors", label: "RAG" },
        { from: "ai", to: "llm", label: "prompts", tone: "info" },
        { from: "agent", to: "core", label: "tool calls" },
        { from: "search-note", to: "vectors" },
      ],
      ...structuredClone(overrides),
    };
  }

  /** A card payment at the till: requests, dashed replies, an approval in green and a step the terminal takes on its own. */
  paymentSequence(overrides = {}) {
    return {
      kind: "sequence",
      title: "Card payment at the till",
      nodes: [
        { id: "shopper", label: "Shopper", shape: "person" },
        { id: "cashier", label: "Cashier", shape: "person" },
        { id: "pos", label: "POS terminal", shape: "client" },
        { id: "card-reader", label: "Card reader", shape: "client" },
        { id: "card-auth", label: "Card auth service", shape: "external" },
      ],
      edges: [
        { from: "shopper", to: "cashier", label: "Hands over the groceries" },
        { from: "cashier", to: "pos", label: "Scans the items" },
        { from: "pos", to: "cashier", label: "Order total", style: "dashed" },
        { from: "cashier", to: "shopper", label: "Asks for payment" },
        { from: "shopper", to: "card-reader", label: "Inserts or taps the card" },
        { from: "card-reader", to: "card-auth", label: "Authorization request" },
        { from: "card-auth", to: "card-reader", label: "Approved", style: "dashed", tone: "positive" },
        { from: "card-reader", to: "pos", label: "Payment approved" },
        { from: "pos", to: "pos", label: "Prints the receipt" },
        { from: "pos", to: "shopper", label: "Receipt", style: "dashed" },
      ],
      ...structuredClone(overrides),
    };
  }
}
