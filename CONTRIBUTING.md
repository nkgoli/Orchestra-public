# Contributing to Orchestra

Thanks for your interest in Orchestra. This page explains how the code is organized, the rules it follows and how to propose a change.

Orchestra's own code is licensed under the [Apache License, Version 2.0](LICENSE). Open an issue to discuss a change before you start substantial work.

## Set up

Follow [Development setup](DEVELOPMENT.md) to install the prerequisites, build the app and run its tests. To understand the system first, read the [architecture overview](docs/architecture/overview.md).

## Repository layout

| Folder | What's in it |
| --- | --- |
| `app/` | The desktop UI (React and TypeScript) |
| `app/src-tauri/` | The native Windows shell (Rust, Tauri), and the only place for OS-specific code |
| `app/src-tauri/cli/` | The `orchestra` command-line tool (Rust) |
| `service/` | The local Orchestra service (Node.js and TypeScript): domain, application, transport and infrastructure layers |
| `runner/` | The Orchestra runner (Rust), which runs commands in isolated workspaces |
| `schemas/` | JSON schemas for the wire format, commands and events |
| `testkit/` | Test fakes for every aggregate |
| `integrations/acp/` | The agent runtime packs: ACP adapters and the bundled tool servers |
| `deploy/` | The phone-access gateway's deployment configurations |
| `scripts/` | Build, check and release scripts |
| `docs/` | User and architecture documentation |

## Rules of the codebase

These keep Orchestra predictable. A change that needs to break one should explain why in its pull request.

- **Orchestra is a dumb pipe.** The service authenticates, validates, records and projects. It never invents work, chooses an owner or recovery step, or advances or closes work for an agent. The Agent and the human decide.
- **The app talks to the service only over loopback HTTP and Server-Sent Events.** No shortcuts around the transport.
- **OS-specific code lives only in `app/src-tauri/`.**
- **Schemas are additive-only.** Never remove or rename a field that might be stored; add a new one.
- **New aggregates ship fakes in `testkit/`** in the same change.
- **Logs are content-free.** Never put prompts, code, credentials, paths, URLs or model and tool output in operational logs. Record identifiers, outcomes and timings.
- **Agents run only over ACP.** Runtime profiles build prompts; they don't parse command-line output.
- **Adjustable numbers go in the limits registry**, `service/src/domain/adjustable-limits.ts`, rather than in new constants, unless a limit protects a contract, a stored record or security. See [Limits](docs/reference/limits.md).
- **Startup validates Orchestra's own state only.** Don't scan or validate project source files during launch or background recovery.

## Engineering standards

The [repository instructions](AGENTS.md) apply to humans and coding agents. Keep the file overview, public contracts and important decisions current. For example, explain why a timed-out assignment must check its receipt before retrying. A second write can duplicate work if the first reply was lost.

Run `npm.cmd run lint` before committing. The engineering check compares changed production TypeScript and JavaScript files against HEAD, including staged and untracked files. It flags new missing file overviews, undocumented exported functions and classes, and direct console calls. It leaves existing findings alone. Review comment quality, error handling and safe diagnostic fields in the diff.

For an already committed branch, run `npm.cmd run check:engineering -- main` with the appropriate base revision. When working under a protected directory such as `.codex`, point `ORCHESTRA_BENCHMARK_DIRECTORY` at a writable scratch directory outside protected folders before running the verification suite. The benchmark creates disposable projects there.

## Check your change

Run the local gates before opening a pull request:

```powershell
npm.cmd run verify -- --quick   # checks and focused tests, while you work
npm.cmd run verify              # full verification with strict Clippy, builds and tests
```

`verify` reports every gate instead of stopping at the first failure. It covers release and setup tests, production reachability, service boundaries, schema compatibility and ACP adapter conformance, and in full mode the builds and tests. Changes to native windows, the credential store or installed agents also need a check in the desktop build.

Format Rust code with `cargo fmt`. Full verification runs `cargo clippy --workspace --all-targets -- -D warnings` for the desktop, CLI and runner, including tests and examples. A warning or a missing Clippy component fails this check. On machines without Cargo, the summary marks all Rust checks as skipped. Quick verification leaves them out.

Tests use generated data. Never commit real credentials, prompts or project content, and enter provider secrets only through the app's secure prompt.

## Propose a change

1. Open an issue that describes the problem or the feature.
2. Fork the repository and create a branch for one change.
3. Make the change with tests, and update the docs for anything a user can see. Use the app's exact labels in docs.
4. Run `npm.cmd run verify`.
5. Open a pull request that says what changed, why, and how you checked it.

## Documentation

Docs live in [`docs/`](docs/README.md) and follow these conventions:

- Write for the person using the app: plain words, short sentences, the app's exact labels in **bold**.
- Diagrams are Mermaid in the page itself. Use `flowchart`, `sequenceDiagram` or `stateDiagram-v2`, which GitHub renders.
- Screenshots live in [`docs/images`](docs/images). Take them at twice the screen's pixel density from a sample project with no personal data, give each one alt text that says what it shows, and keep each file small (a 256-colour PNG is usually enough).
- Link related pages, and add new pages to [`docs/README.md`](docs/README.md) and [`llms.txt`](llms.txt).

## Security

Report vulnerabilities privately, as described in the [security policy](SECURITY.md). Don't open a public issue for them.
