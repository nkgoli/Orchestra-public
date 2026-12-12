# Request lifecycle

This page follows one request through Orchestra's components: from a chat message to the Agent's reply, through delegated Tasks to a merged result, and back to the screen. Read [Architecture overview](overview.md) first for the components themselves.

## 1 · A message and a direct reply

```mermaid
sequenceDiagram
    autonumber
    actor You
    participant UI as Desktop UI
    participant S as Local service
    participant DB as Event store
    participant H as Agent runtime host
    participant A as The Agent (model)

    You->>UI: Type a request and send
    UI->>S: POST message (idempotency key)
    S->>S: Authenticate, check project access
    S->>DB: Append "message committed"
    S-->>UI: Receipt
    S-->>UI: SSE: project changed
    S->>H: Wake the Agent (your lane goes first)
    H->>A: Prompt: standing instructions, project overview, your message
    A->>H: Tool calls, e.g. read project context
    H->>S: Orchestra tool requests
    S-->>H: Results
    A->>H: Reply
    H->>S: Agent reply
    S->>DB: Append "reply committed"
    S-->>UI: SSE: project changed
    UI->>S: GET project view
    UI-->>You: The reply appears in Project Chat
```

- **Step 2 is safe to repeat.** If the receipt is lost, the UI resends the same message with the same key, and the service returns the original receipt instead of recording it twice. [Message route](../../service/src/transport/collaboration-routes.ts) · [Desktop chat client](../../app/src/client/live-cockpit.ts)
- **Step 7: your messages come first.** The Agent runs one turn at a time. Queued turns that answer you run before every other queued wake-up. A message you send during a running turn joins that turn when the runtime accepts input mid-turn.
- **Steps 9 to 11: tools are typed commands.** The Agent acts on the project only through Orchestra's tools, and each tool call is validated and recorded like any other command. [Agent tools](../../service/src/application/manager-mcp-controller.ts)

## 2 · Delegation, execution and settlement

```mermaid
sequenceDiagram
    autonumber
    participant A as The Agent
    participant S as Local service
    participant DB as Event store
    participant H as Agent runtime host
    participant W as Subagent (one per Task)
    participant G as Project Git

    A->>S: delegate_work: Tasks with owner, goal, done when, checks, paths
    S->>S: Validate authority, profiles, dependencies, paths
    S->>DB: Append Tasks (Backlog, then Ready when dependencies are done)
    loop Each ready Task, while a slot is free (6 by default)
        S->>H: Start a fresh subagent from the Task's profile
        H->>W: Task brief, tools for this Task, its checkout
        W->>G: Edit and commit its own paths in the checkout
        W->>S: Submit result (report, artifacts, commit)
        S->>DB: Append submission, acknowledge at once
    end
    Note over S: Settlement queue, one job at a time per project
    S->>S: Run project checks on the result
    S->>G: Merge into the project's branch
    S->>DB: Close the Task, start its dependents
    S->>A: Request settled: wake the Agent once to review
    A->>S: Optional: one fix Task for every finding
    A->>S: Reply to you with the outcome
```

- **Steps 1 to 3: Orchestra validates, but doesn't choose.** The Agent picks the owner and writes the Task. The service checks authority, profiles, dependencies and path ownership, and refuses a Task it can't run with a typed reason. [Delegation](../../service/src/application/manager-mcp-controller.ts)
- **Steps 4 to 6: a fresh subagent per Task.** The subagent keeps its conversation and checkout across retries of the same Task. [ACP backend](../../service/src/infrastructure/runtime/acp-agent-backend.ts) · [Task executor](../../service/src/infrastructure/runtime/local-coding-agent-work-executor.ts)
- **Steps 8 to 9: acknowledged first, settled after.** The submission is acknowledged as soon as it is durably recorded. The follow-up work of checks, merge, closing the Task, starting dependents and waking the Agent runs on the project's settlement queue. No agent waits for a settlement pass. [Settlement queue](../../service/src/application/project-settlement-queue.ts) · [Git workspace](../../service/src/infrastructure/runtime/local-project-git-workspace.ts)
- **Steps 13 to 15: one review per request.** When a Task finishes while others of the same request are still working, the Agent is woken once to file independent work for idle subagents. When the last Task ends, it reviews the whole request, or gives the review to a Code reviewer profile as the request's one fix Task.

## 3 · Live updates

```mermaid
sequenceDiagram
    participant UI as Desktop UI
    participant S as Local service
    UI->>S: Open event stream (from last position)
    loop While the app is open
        S-->>UI: event: project changed (position)
        UI->>S: GET project view
        S-->>UI: View: chat, Tasks, agents, decisions waiting on you
    end
    Note over UI,S: After a dropped connection, the UI reopens the stream<br/>from its saved position, so no change is missed
```

Server-Sent Events only say that something changed. The UI then reads the project view, which the service builds from the event store. The view carries the working set: open Tasks in full, and closed Tasks as summaries whose details load when opened. [Live client](../../app/src/client/live-cockpit.ts) · [Task detail route](../../service/src/transport/task-detail-routes.ts)

## 4 · How the Agent's turns are queued

```mermaid
flowchart LR
    subgraph human ["Your lane: runs first"]
        h1["Your message"]
        h2["A decision you made"]
        h3["Continuation of a turn<br/>that was answering you"]
    end
    subgraph other ["Other wake-ups: in arrival order"]
        o1["A Task finished"]
        o2["A request settled"]
        o3["A subagent's question<br/>or blocker"]
    end
    human --> turn(["The Agent's next turn<br/>one at a time"])
    other --> turn
```

A running turn is never interrupted. A turn that answers you does what you asked and replies, and leaves reviews and other wake-ups to their own turns. When the Agent is woken by a subagent's question, it takes every other question and blocker still waiting in the same turn.

## Related pages

- [Agents and Tasks](../concepts/agents-and-tasks.md): statuses and settlement from the user's side.
- [Events and state](events-and-state.md): why retries and restarts are safe.
- [Agent runtime](agent-runtime.md): sessions, prompts and tools.
