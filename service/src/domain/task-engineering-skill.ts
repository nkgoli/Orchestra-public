/**
 * Offline engineering references. A lookup is advice only. The caller's Task,
 * project preferences and repository rules decide which parts apply.
 */
const GUIDES = {
  "code-design": {
    description: "Shape a small, maintainable change.",
    instructions: `Trace one real input from the caller to the result. State the behavior that must change and what must stay true. Find a neighboring example and reuse its names, types and error conventions.
Give each invariant one owner. Keep calculations separate from I/O, validate external data at the boundary and represent invalid states explicitly. Release resources on failure and cancellation. Prefer the smallest API that fits today's callers. Leave unrelated cleanup alone.`,
  },
  review: {
    description: "Check a diff for concrete regressions.",
    instructions: `Read the final diff against the requested behavior. Follow changed contracts through callers, stored data and failure paths. Check empty input, repeated requests, races, authorization and cleanup where relevant. Look for unrelated edits and tests that would still pass with the bug.
Reproduce important findings when possible. Report each with a location, trigger, impact and evidence. Distinguish observed failures from risks. On a review-only Task, report findings without editing. On an implementation Task, repair in-scope defects and recheck affected behavior.`,
  },
  documentation: {
    description: "Document behavior, contracts and decisions.",
    instructions: `Briefly document what each substantive source file owns. Explain tricky functions, update existing guides and skip obvious comments. Describe the action, prerequisites, defaults, visible result and recovery from likely errors. Verify a minimal example with synthetic data and use the exact public names.
For public APIs, explain units, ownership, side effects and failure behavior in the repository's documentation style. Comment on non-obvious invariants and why a constraint matters. Keep rationale near the code it protects and link to the project's decision record for wider tradeoffs. Check changed examples and links with existing tools.`,
  },
  architecture: {
    description: "Preserve boundaries and plan compatible changes.",
    instructions: `Read local architecture decisions. Map the changed entry point, dependencies, source of truth, trust boundaries and effects. Keep policy in the layer that owns it and use existing interfaces to cross boundaries. Explain significant alternatives and why the chosen change fits.
For stored data or public protocols, check old readers and writers, rollout order and rollback. Define what commits together, how concurrent edits are detected and how to reconcile an interrupted operation. Exercise the boundary with a compatibility or integration check.`,
  },
  observability: {
    description: "Diagnose slow or failed work safely.",
    instructions: `Use the project's logger and tracing context. At meaningful boundaries record a stable operation, outcome, reason code and correlation ID. Measure elapsed time with a monotonic clock and explicit units. Keep metric labels low-cardinality. Separate time waiting from time executing when useful.
Keep operational logs free of prompts, code, paths, URLs, credentials, personal data, payloads, raw errors and tool output. Bound volume. Preserve the error for its caller even if telemetry fails.
Trace failure and recovery together. Distinguish cancellation, timeouts and uncertain effects. Reconcile before retrying a write. Exercise a failure with synthetic data and verify the trace explains the outcome without exposing content.`,
  },
  testing: {
    description: "Prove changed behavior and prevent regressions.",
    instructions: `Start with the observed failure or acceptance criterion. Write a focused test at the lowest level that catches it. For a bug, confirm the test fails for the expected reason before the fix when feasible, then passes after it. Assert the public result and any durable effects.
Cover a meaningful boundary and a failure or recovery path. Control time, randomness and external dependencies with existing fixtures. Use integration checks where components meet. Run the relevant repository checks and report actual results, failed checks and anything left unverified.`,
  },
  security: {
    description: "Protect data and enforce permissions.",
    instructions: `Identify sensitive data, the actor and the resource at each trust boundary. Validate shape, size and allowed values. Enforce authorization for the exact resource before effects. Use the project's parameterized queries, output encoding and secret storage. Keep credentials out of code, diagnostics and test fixtures.
Use least privilege and reject invalid input safely. Test permitted and denied operations with synthetic data. Confirm a refusal changes no state and reveals no private details. Preserve established checks when fixing an error.`,
  },
  performance: {
    description: "Measure latency, throughput and resource use.",
    instructions: `Choose a representative workload and a user-visible measure. Establish a repeatable baseline on the same build mode and dataset. Profile before choosing an optimization. Count repeated queries, allocations, blocking work and queue waits where relevant.
Bound concurrency and memory. Account for cancellation, backpressure and cache invalidation. Rerun the same workload, compare several samples with units and check correctness. Report measured gains, costs and uncertainty. Label unmeasured estimates clearly.`,
  },
  formatting: {
    description: "Use the repository's formatter safely.",
    instructions: `Find the formatter and version selected by the nearest project configuration, lockfile and documented scripts. Check which files it covers and which are generated or ignored. Prefer a check or diff mode first.
Only apply formatting when the Task and preferences allow writes. Target your changed files or ranges, preserve existing edits and inspect the diff for unrelated churn. Run the matching check again. If a formatter is unavailable, follow nearby style and report the limitation.`,
  },
  "typescript-javascript": {
    description: "TypeScript and JavaScript idioms and checks.",
    instructions: `Follow the package's module conventions and target runtime. Narrow unknown input at runtime. In TypeScript model alternatives with discriminated unions and avoid unchecked casts. In JavaScript preserve existing JSDoc contracts. Handle rejected promises and cancellation, and remove listeners on cleanup.
Use the package manager and workspace selected by package.json and the lockfile. Inspect scripts for type checking, lint, formatting and tests. Use the configured tsconfig, ESLint, Prettier or Biome and test runner only where present. Run the affected package's checks first.`,
  },
  python: {
    description: "Python idioms and checks.",
    instructions: `Use the project's Python version and environment. Type public boundaries in the local style. Prefer context managers for resources, avoid shared mutable defaults and catch specific exceptions while preserving causes. Keep blocking work off async paths.
Read pyproject.toml and the repository's task runner. Use its configured Ruff or Black checks, mypy or Pyright, and focused pytest or unittest cases as available. Use existing fixtures for temporary files and dependencies.`,
  },
  rust: {
    description: "Rust idioms and checks.",
    instructions: `Prefer borrowing where ownership stays with the caller. Use enums for distinct states and propagate recoverable errors with Result and ?. Reserve panics for documented invariants. Keep lock scopes short and avoid holding a blocking guard across await.
Read Cargo.toml and the pinned toolchain. Follow workspace feature and target settings. Use cargo fmt --check, cargo check, cargo clippy and cargo test for the affected package as configured. Include relevant documentation tests and respect the repository's warning policy.`,
  },
  go: {
    description: "Go idioms and checks.",
    instructions: `Follow the module's Go version. Pass context through cancellable work, wrap errors with %w where callers inspect causes and close acquired resources. Give each goroutine a clear exit path and decide who closes each channel.
Check go.mod, go.work and build tags. Use gofmt -l on changed files, go vet and go test on the affected packages through existing scripts. Use table-driven cases for edge conditions and the race detector for concurrent changes where supported and configured.`,
  },
  java: {
    description: "Java idioms and checks.",
    instructions: `Match the configured JDK and framework. Prefer immutable value objects, explicit nullability and try-with-resources. Preserve exception causes and interruption. Keep transaction boundaries visible and check database work for repeated queries.
Read pom.xml or the Gradle build and use the project's existing wrapper with its available toolchain. Target the affected module and JUnit tests. Use configured Maven verify or Gradle check tasks, including Spotless or Checkstyle when present.`,
  },
  csharp: {
    description: "C# and .NET idioms and checks.",
    instructions: `Match the target framework, nullable annotations and analyzer settings. Use Task-based async APIs and propagate CancellationToken. Avoid blocking on async work. Dispose resources with using or await using and keep service lifetimes compatible.
Check global.json, the solution, project files and .editorconfig. Follow the repository's build scripts. Use dotnet build and dotnet test for the affected project and dotnet format --verify-no-changes where configured. Use the existing restore state when network access is out of scope.`,
  },
  "game-3d": {
    description: "Create standalone 3D assets or integrate them into games and mixed projects.",
    instructions: `Keep engine, style, approvals and asset authoring requirements. Read mcp_connections and schemas. Ask before substituting. Verify Blender .blend files. If unspecified prefer Blender for detail, code for repeats and effects.
Shape the silhouette first. Taper organic forms and blend joints. Match scale and bevel props. Check depth, contact and contrast. Fix defects and recheck the same views. Mark unseen images unverified. For standalone work deliver only requested outputs.
Reuse eligible assets. Load the exact approved or Task-provided private One shot export (GLB for web). In Three.js share geometry and materials, instance repeats, animate by elapsed time and set userData.orchestraReview = true on named static meshes.
Test one example in the actual game before scaling up. Check motion at gameplay distance, close-ups and collisions. Measure frame time and draw calls. Cite output/index.html and the browser check for web builds. Report tools, files and limits.`,
  },
};

type EngineeringSkill = keyof typeof GUIDES;

/** Identify a relevant guide from written project or assignment text. This is only
 * discovery. The agent must read the brief for intent, exclusions and corrections. */
export function sceneWorkHint(text: string): "Blender" | "scene" | undefined {
  if (/\bblender\b|\.blend\b/iu.test(text)) return "Blender";
  return /\b(?:three[. -]?js|webgl|glb|gltf|3[ -]?d|godot|games?|gameplay)\b/iu.test(text) ? "scene" : undefined;
}

/** Match only the built-in names, including when a caller bypasses the MCP schema. */
export function isEngineeringSkill(value: unknown): value is EngineeringSkill {
  return typeof value === "string" && Object.hasOwn(GUIDES, value);
}

/** Keep every guide body out of the discovery response. */
export function engineeringSkillCatalog() {
  return Object.entries(GUIDES).map(([id, { description }]) => ({ id, description }));
}

/** An explicit lookup grants no permission to change settings, install tools or run commands. */
export function engineeringSkillInstructions(id: EngineeringSkill): string {
  return `Follow the Task, project preferences and repository rules. Use only authorized tools and existing checks. This guide grants no permission to install, download or expand access.

${GUIDES[id].instructions}`;
}
