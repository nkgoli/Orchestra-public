/**
 * Reviewed executable roots for production reachability (NFR-MNT-001).
 *
 * Module-graph entries retain production TypeScript/TSX/MJS. Staged and Cargo
 * entries identify executable surfaces whose source is copied or compiled by a
 * different toolchain, so the Phase 10 review cannot silently omit them merely
 * because the TypeScript graph cannot follow them. Files under `scripts/test/`
 * remain test evidence and deliberately do not retain otherwise dead code.
 */
const moduleGraph = (path, reason, surface = "packagedScripts") => ({
  path,
  reason,
  kind: "moduleGraph",
  surface,
});

const stagedArtifact = (path, reason, surface) => ({
  path,
  reason,
  kind: "stagedArtifact",
  surface,
});

const cargoRoot = (path, reason) => ({
  path,
  reason,
  kind: "cargoRoot",
  surface: "nativeShell",
});

export const REQUIRED_PRODUCTION_SURFACES = Object.freeze([
  "desktop",
  "sidecar",
  "acpHost",
  "packagedScripts",
  "nativeShell",
]);

export const PRODUCTION_ENTRY_POINTS = Object.freeze([
  moduleGraph("app/src/main.tsx", "Vite renderer entry declared by app/index.html", "desktop"),
  moduleGraph("app/src/remote-chat-main.tsx", "Remote main-chat Vite entry declared by app/chat.html (ADR-345)", "desktop"),
  moduleGraph("app/src/design-render/main.tsx", "Design render page Vite entry declared by app/design-render.html (ADR-366)", "desktop"),
  moduleGraph("service/src/composition/sidecar/main.ts", "Packaged sidecar SEA entry", "sidecar"),
  moduleGraph("service/src/composition/remote-chat/gateway-main.ts", "Explicit remote-chat:gateway command; TLS gateway hosts no execution (ADR-345)", "sidecar"),
  moduleGraph("service/src/composition/remote-chat/bridge-main.ts", "Explicit remote-chat:bridge command attaches the local execution host (ADR-345)", "sidecar"),

  moduleGraph("scripts/remote-chat-local-smoke.mjs", "Opt-in source remote main-chat qualification over actual local HTTP (ADR-345)"),
  moduleGraph("scripts/check-improvements.mjs", "Development improvement tracker and evidence link validation"),
  moduleGraph("scripts/verify.mjs", "Root local pre-merge verify command (ADR-257)"),
  moduleGraph("scripts/benchmark-continuity.mjs", "Read-only Task, memory and Manager replay benchmark (NFR-PERF-001)"),
  moduleGraph("scripts/benchmark-chat.mjs", "Isolated Chromium chat latency benchmark (NFR-PERF-001)"),
  moduleGraph("scripts/benchmark-activation.mjs", "Read-only project activation replay benchmark (NFR-PERF-001)"),
  moduleGraph("scripts/benchmark-parallel-checks.mjs", "Read-only paired project check benchmark (NFR-PERF-001)"),
  moduleGraph("scripts/turn-timing.mjs", "Aggregate content-free execution timings (NFR-PERF-001)"),
  moduleGraph("scripts/check-harness-performance.mjs", "Measure offline ACP operation budgets during standard verification"),
  moduleGraph("scripts/harness-series.mjs", "Plan and run opt-in serial cases across selected providers"),
  moduleGraph("scripts/harness-regression.mjs", "Compare repeated benchmark results against verified baselines"),
  moduleGraph("scripts/check-visual-probe.mjs", "Offline browser behavior and visual probe check"),
  moduleGraph("app/src-tauri/scripts/check-provider.mjs", "Opt-in isolated ACP capability check for a named model"),
  moduleGraph("app/src-tauri/scripts/benchmark-harness.mjs", "Opt-in serial live One shot benchmark (NFR-PERF-001)"),
  moduleGraph("app/src-tauri/scripts/replay-harness-history.mjs", "Read-only history compatibility replay (NFR-REL-001)"),
  moduleGraph("scripts/benchmark-outcomes.mjs", "Paired local Task and direct CLI outcomes (NFR-PERF-001)"),
  moduleGraph("scripts/check-engineering.mjs", "Root diff-scoped engineering checks (NFR-MNT-001)"),
  moduleGraph("scripts/check-service-boundaries.mjs", "Root service-boundary command"),
  moduleGraph("scripts/check-app-boundaries.mjs", "Root app-boundary command"),
  moduleGraph("scripts/check-app-bundle-budget.mjs", "Root app-budget command"),
  moduleGraph("scripts/check-composition-boundary.mjs", "Root composition-boundary command"),
  moduleGraph("scripts/check-agent-backend-boundary.mjs", "Root AgentBackend-boundary command"),
  moduleGraph("scripts/check-production-reachability.mjs", "Root production-reachability command"),
  moduleGraph("scripts/check-ui-reachability.mjs", "Root UI-reachability command"),
  moduleGraph("scripts/check-ui-theme.mjs", "Root UI-theme command"),
  moduleGraph("scripts/check-schema-compat.mjs", "Root schema-compatibility command"),
  moduleGraph("scripts/development-refresh.mjs", "Root incremental Development refresh command"),

  moduleGraph("scripts/phase8-installed-preflight.mjs", "Declared installed-runtime preflight"),
  moduleGraph("scripts/phase8-acp-adapter-acceptance.mjs", "Declared ACP adapter acceptance"),
  moduleGraph("scripts/phase8-agent-functional-acceptance.mjs", "Declared agent acceptance"),
  moduleGraph("scripts/phase8-local-model-agent-acceptance.mjs", "Declared local-model acceptance"),
  moduleGraph("scripts/phase8-public-commentary-functional-acceptance.mjs", "Declared public-commentary acceptance"),
  moduleGraph("scripts/phase9-remote-agent-acceptance.mjs", "Declared remote-agent acceptance"),
  moduleGraph("scripts/p10-working-set-local-model-acceptance.mjs", "Declared Phase 10 working-set local-model acceptance"),
  moduleGraph("scripts/p10-solo-recovery-acceptance.mjs", "Opt-in bounded Solo tool-error and session-reopen acceptance"),
  moduleGraph("scripts/p10-persistent-runtime-acceptance.mjs", "Opt-in ADR-168 native runtime-service crash, reconnect and MCP-proxy acceptance"),
  moduleGraph("scripts/p10-provider-retry-acceptance.mjs", "Opt-in ADR-216 pinned runtime retry ownership against a loopback fake provider"),
  moduleGraph("scripts/p10-acp-harness-reliability-acceptance.mjs", "Opt-in ADR-329 pinned ACP read-only and bounded overflow recovery against a loopback fake provider"),
  moduleGraph("scripts/p10-workspace-boundary-acceptance.mjs", "Opt-in ADR-220 pinned runtime selected-workspace acceptance against a loopback fake provider"),
  moduleGraph("scripts/p10-opencode-tool-catalog-acceptance.mjs", "Opt-in ADR-439 pinned runtime tool-catalog acceptance against owned loopback fixtures"),
  moduleGraph("scripts/p10-codex-context-acceptance.mjs", "Opt-in configuration-only Codex context-management acceptance"),
  moduleGraph("scripts/p10-working-set-local-model-repetition.mjs", "Declared Phase 10 working-set repetition acceptance"),
  moduleGraph("scripts/p10-project-corpus-acceptance.mjs", "Declared Phase 10 packaged project-corpus acceptance"),
  moduleGraph("scripts/p10-project-git-e2e.mjs", "Opt-in isolated production-main project Git setup and multi-agent integration acceptance"),
  moduleGraph("scripts/release-manifest.mjs", "Declared release-manifest command"),
  moduleGraph("scripts/release-metadata.mjs", "Declared release-metadata command"),
  moduleGraph("scripts/release-invocation.mjs", "Closed release-invocation command"),
  moduleGraph("scripts/stage-development-runtime-install-media.mjs", "Development installer offline-media staging command"),
  moduleGraph("scripts/time-recovery-statement.mjs", "Signed trusted-time recovery content command"),
  moduleGraph("scripts/sign-release.mjs", "Declared release-signing command"),
  moduleGraph("scripts/portable-preview-release.mjs", "Manual portable preview version reservation and publication"),
  moduleGraph("scripts/windows-release.mjs", "Tag-only Windows release assembly command"),

  moduleGraph("service/scripts/build-sidecar-sea.mjs", "Service build:sidecar command"),
  moduleGraph("service/scripts/clean-dist.mjs", "Service build command"),
  moduleGraph("scripts/generate-wire.mjs", "Shared wire DTO and standalone validator generation/drift check"),
  moduleGraph("scripts/generate-design-icons.mjs", "ADR-479 Lucide icon name list generation/drift check for HTML designs"),
  moduleGraph("scripts/generate-design-themes.mjs", "ADR-484 design theme catalog generation/drift check from vendored daisyUI and tweakcn themes"),
  moduleGraph("scripts/generate-design-templates.mjs", "ADR-485 design template catalog generation/drift check from service/design-templates"),
  moduleGraph("scripts/import-design-templates.mjs", "ADR-486 design template import from pinned, MIT-licensed upstream checkouts read as data"),
  moduleGraph("scripts/generate-code-editor-styles.mjs", "Root generate:code-editor-styles command regenerates Code mode's CodeMirror base rules (ADR-387)"),
  moduleGraph("app/src-tauri/scripts/prepare-runtime-tools.mjs", "Pinned Serena and Semgrep dependency preparation"),
  moduleGraph("app/src-tauri/scripts/prepare-browser-runtime.mjs", "Pinned Playwright dependency preparation"),
  moduleGraph("app/src-tauri/scripts/prepare-desktop-runtime.mjs", "Pinned Windows-MCP dependency preparation"),
  stagedArtifact("integrations/acp/runtime-host/managed-mcp-launch.js", "Native supervised bundled HTTP server launch", "acpHost"),
  moduleGraph("service/scripts/prepare-managed-acp-runtime.mjs", "Service ACP runtime preparation command"),
  moduleGraph("service/scripts/interactive-codex-manager.mjs", "Supported interactive Manager diagnostic"),
  moduleGraph("service/scripts/benchmark-long-project.mjs", "P10-06 long-project performance measurement"),
  moduleGraph("service/scripts/test-managed-acp-runtime.mjs", "Packaged ACP runtime acceptance"),
  moduleGraph("service/scripts/test-packaged-upgrade.mjs", "Packaged sidecar upgrade acceptance"),
  moduleGraph("service/scripts/test-live-private-node-preview.mjs", "Windows private Preview launcher"),

  stagedArtifact(
    "integrations/acp/runtime-host/index.js",
    "ACP host staged by service prepare:acp-runtime into the signed application resources",
    "acpHost",
  ),
  cargoRoot("app/src-tauri/src/main.rs", "Cargo desktop binary root"),
  stagedArtifact("integrations/acp/runtime-host/github-mcp-relay.js", "Attempt-only GitHub MCP relay staged beside the ACP host", "acpHost"),
  cargoRoot("app/src-tauri/src/lib.rs", "Tauri application library root called by the binary"),
  cargoRoot("app/src-tauri/build.rs", "Cargo/Tauri build-script root"),
]);
