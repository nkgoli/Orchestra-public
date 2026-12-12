# Events and state

Orchestra's reliability comes from one design decision: **the event store is the truth**. Every change to a project is an event, appended once and never edited. Everything else, including the views the UI draws, is derived from those events and can be rebuilt. This page explains the pieces that make retries, restarts and recovery safe.

## One transaction per change

```mermaid
flowchart LR
    cmd["Command<br/>with idempotency key<br/>and expected version"] --> check{"Authenticated?<br/>Version matches?<br/>Key already used?"}
    check -- "key used" --> receipt["Return the original receipt"]
    check -- "version changed" --> conflict["Typed conflict<br/>back to the caller"]
    check -- "valid" --> tx
    subgraph tx ["One SQLite transaction"]
        e["Append the event"]
        o["Add an outbox entry"]
        p["Assign feed positions"]
        r["Store the idempotency receipt"]
    end
    tx --> proj["Projectors update<br/>the project's views"]
    proj --> sse["SSE: project changed"]
    tx --> out["Outbox delivers<br/>to its consumers"]
```

- **Idempotency.** Every command carries an idempotency key. A retried command with the same key returns the original receipt, so a lost acknowledgement can never record work twice.
- **Expected versions.** A command names the version of the thing it changes. If the version moved on, the command is refused with a typed conflict, and the caller decides what to do next. Orchestra never resolves the conflict by guessing.
- **Atomic append.** The event, its outbox entry, its positions and its idempotency receipt are written in one transaction. There is no way to append an event without the rest.
- **Gap-free positions.** Each event gets positions in its own stream, its project's feed and its run, with no gaps even under concurrent writers. The UI uses these positions to resume its event stream exactly where it left off.
- **The outbox.** Consumers claim outbox entries under a lease and acknowledge them when done, so every event is delivered even if a consumer stops halfway.

[Event store](../../service/src/infrastructure/event-store/sqlite-event-store.ts) · [Append core](../../service/src/infrastructure/event-store/append.ts)

## Projections

The UI never reads events directly. It reads **projections**: views of the project built from the events by projectors. Each projection is a cache. If one is lost or its format changes, it is rebuilt from the event store.

The main projection is the **project view**: the chat, the Tasks, the agents and the decisions waiting on you. It carries the working set. Open Tasks are included in full. Closed and cancelled Tasks travel as summaries, and their details load when you open them. A project's size never makes it unopenable. When the view would grow past its size budget, 8 MiB by default, the oldest entries are trimmed first and open work is always kept. Some views are read only when you open them: a closed Task's details, a Task's **Timing and helpers**, and **Needs you**, which reads each project in turn.

## Fences

Work that has side effects, such as an agent editing files or a command running, carries a **fence**: the Task's owner, its assignment generation and the attempt number. Every effect is checked against the current fence, inside the same transaction as the event it records.

```mermaid
flowchart LR
    call["A subagent's call<br/>(owner, generation, attempt)"] --> f{"Still this<br/>subagent's Task?"}
    f -- "yes" --> ok["Accepted and recorded"]
    f -- "handed over, re-assigned,<br/>redefined or finished" --> stale["Refused with a typed reason.<br/>Recorded for reconciliation.<br/>Never retried blindly."]
    f -- "only bookkeeping changed" --> drift["Accepted, with a<br/>content-free warning"]
```

A call is refused only when the Task is no longer that subagent's to work on: another owner, a later handover, another attempt, a Task that is no longer in progress, or a Task whose definition changed. Changes that don't affect the work, such as a new priority, let the call proceed with a warning.

## Effect certainty

The runner and the runtime host report not only what happened, but whether it **certainly** happened. That distinction drives recovery:

| Outcome | What Orchestra does |
| --- | --- |
| The effect certainly didn't happen, e.g. a start failed before the agent ran | Safe to retry within the recorded limit |
| The effect certainly happened | Recorded; never repeated |
| Uncertain, e.g. the process was lost mid-command | Reported as uncertain. Recovery inspects the state before deciding, and never replays the operation blindly. |

## After a restart

When the service starts, it validates only Orchestra's own state: its database, Tasks, chat, settings and delivery records. It doesn't scan your project's source files. It then reconciles running work. Assignments whose state is known resume. Starts that failed before execution can be retried within their limit. Anything uncertain is reported for the Agent or you to decide. [Task activation](../../service/src/application/managed-task-activation-service.ts) · [Recovery coordinator](../../service/src/application/task-recovery-coordinator.ts)

## Related pages

- [Recovery](../concepts/recovery.md): the same guarantees, as you experience them.
- [Request lifecycle](request-lifecycle.md): where these mechanisms appear in a request.
- [Data and storage](../reference/data-and-storage.md): where the event store and other files live.
