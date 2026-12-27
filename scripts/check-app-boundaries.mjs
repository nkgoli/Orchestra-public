/** Check renderer/native separation, the exact IPC command surface, production CSP and workspace presentation boundaries. */

import { readFile, readdir } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const rendererRoot = join(root, "app", "src");
const nativeRoot = join(root, "app", "src-tauri");
const violations = [];

for (const file of await walk(rendererRoot)) {
  if (![".ts", ".tsx", ".js", ".jsx"].includes(extname(file))) continue;
  const content = await readFile(file, "utf8");
  const name = slash(relative(root, file));
  if (
    content.includes("@tauri-apps/") &&
    name !== "app/src/shell/tauri-bridge.ts"
  ) {
    violations.push(`${name}: Tauri imports are allowed only in tauri-bridge.ts`);
  }
  for (const forbidden of [
    "node:child_process",
    "node:fs",
    "node:sqlite",
    "windows-sys",
    "windows::",
    "HKEY_",
    "CreateProcess",
  ]) {
    if (content.includes(forbidden)) {
      violations.push(`${name}: forbidden renderer/native boundary token ${forbidden}`);
    }
  }
}

const nativeSource = await readFile(join(nativeRoot, "src", "lib.rs"), "utf8");
const deliveryPreviewNativeSource = await readFile(
  join(nativeRoot, "src", "delivery_preview.rs"),
  "utf8",
);
const designViewNativeSource = await readFile(
  join(nativeRoot, "src", "design_view.rs"),
  "utf8",
);
const browserTabNativeSource = await readFile(
  join(nativeRoot, "src", "browser_tab.rs"),
  "utf8",
);
const windowChromeNativeSource = await readFile(join(nativeRoot, "src", "window_chrome.rs"), "utf8");
const mcpOAuthNativeSource = await readFile(join(nativeRoot, "src", "mcp_oauth_browser.rs"), "utf8");
const agentDownloadsNativeSource = await readFile(join(nativeRoot, "src", "agent_downloads.rs"), "utf8");
const mainWindowNativeSource = await readFile(join(nativeRoot, "src", "main_window.rs"), "utf8");
const commands = [
  ...`${nativeSource}\n${deliveryPreviewNativeSource}\n${designViewNativeSource}\n${browserTabNativeSource}\n${windowChromeNativeSource}\n${mcpOAuthNativeSource}\n${agentDownloadsNativeSource}`.matchAll(
    /#\[tauri::command\]\s*(?:pub\s+)?(?:async\s+)?fn\s+([a-zA-Z0-9_]+)/gu,
  ),
].map((match) => match[1]);
const permittedCommands = [
  "connection_bootstrap",
  "credential_begin_secure_entry",
  "credential_rotate_secure_entry",
  "credential_metadata",
  "credential_delete",
  "notification_present_attention",
  "deep_link_take_pending",
  "service_lifecycle_observe",
  "service_lifecycle_request",
  "runtime_dependencies_observe",
  // ADR-329: first-launch agent tools setup; no argument crosses except the native picker's own folder.
  "runtime_dependencies_status",
  "runtime_dependencies_install",
  "runtime_dependencies_install_from_folder",
  "diagnostics_record",
  "diagnostics_reveal",
  "delivery_preview_webview_open",
  "delivery_preview_webview_probe_readiness",
  "delivery_preview_webview_capture",
  "delivery_preview_webview_layout",
  "delivery_preview_webview_set_shell_obscured",
  "delivery_preview_webview_close",
  // ADR-404: the isolated design view takes a loopback capability address, geometry and zoom; nothing else crosses.
  "design_view_webview_open",
  "design_view_webview_layout",
  "design_view_webview_set_shell_obscured",
  "design_view_webview_close",
  "browser_tab_webview_open",
  "browser_tab_webview_layout",
  "browser_tab_webview_navigate",
  "browser_tab_webview_back",
  "browser_tab_webview_forward",
  "browser_tab_webview_reload",
  "browser_tab_webview_close",
  "window_chrome_observe",
  "window_chrome_request",
  // ADR-455: validated HTTPS PKCE authorization pages only, never tokens or arbitrary schemes.
  "mcp_oauth_open_browser",
  // First start: names an agent from a closed native list of official download pages; no address crosses.
  "agent_download_open",
];
if (JSON.stringify(commands) !== JSON.stringify(permittedCommands)) {
  violations.push(
    `app/src-tauri/src/lib.rs: native command set ${JSON.stringify(commands)} ` +
      `does not match ${JSON.stringify(permittedCommands)}`,
  );
}

// UI-159/NFR-UX-001: Windows child WebView creation must leave the invoking
// WebView callback before its controller can initialize (Tauri's async-command rule).
for (const [file, source, command] of [
  ["delivery_preview.rs", deliveryPreviewNativeSource, "delivery_preview_webview_open"],
  ["design_view.rs", designViewNativeSource, "design_view_webview_open"],
  ["browser_tab.rs", browserTabNativeSource, "browser_tab_webview_open"],
]) {
  const asynchronousCommand = new RegExp(
    `#\\[tauri::command\\]\\s*(?:pub\\s+)?async\\s+fn\\s+${command}\\s*\\(`,
    "u",
  );
  if (!asynchronousCommand.test(source)) {
    violations.push(
      `app/src-tauri/src/${file}: ${command} must be an async command to avoid a Windows WebView creation deadlock`,
    );
  }
}

// Visible-frame review has one fixed read-only PNG operation on the generated app child.
// Keep capture out of the readiness probe, lifecycle hooks and all automation.
const capture = deliveryPreviewNativeSource.match(/fn capture_visible_frame\(child: tauri::Webview\)[\s\S]*?\n\}/u)?.[0] ?? "";
const request = deliveryPreviewNativeSource.match(/pub async fn delivery_preview_webview_capture\([\s\S]*?\n\}/u)?.[0] ?? "";
if (!capture.includes("CapturePreviewCompletedHandler") ||
    (capture.match(/\.CapturePreview\(/gu) ?? []).length !== 1 ||
    /ExecuteScript|CallDevToolsProtocolMethod|Navigate\(|\.eval\(/u.test(capture) ||
    deliveryPreviewNativeSource.replace(capture, "").includes("CapturePreview") ||
    !request.includes('webview.label() != "main"') || !request.includes(".get_webview(PREVIEW_LABEL)") ||
    !request.includes("request: PreviewReadinessRequest") ||
    (request.match(/visible_instance\(&state, &request\)/gu) ?? []).length !== 2) {
  violations.push("app/src-tauri/src/delivery_preview.rs: only the current visible Preview may be captured for local review");
}

for (const retiredPreviewAutomation of [
  "PreviewControlOperation",
  "PreviewControlRequest",
  "PreviewExpectation",
  "TargetAction",
  "accessibility_snapshot_script",
  "RESET_STORAGE_SCRIPT",
  "data-orchestra-target",
]) {
  if (deliveryPreviewNativeSource.includes(retiredPreviewAutomation)) {
    violations.push(
      `app/src-tauri/src/delivery_preview.rs: retired Preview WebView automation token ${retiredPreviewAutomation}`,
    );
  }
}

// ADR-404: the design view shows agent-written HTML, so it keeps scripts, devtools, extensions, downloads and popups off,
// and the shell never runs or injects script into it.
for (const required of [
  ".disable_javascript()",
  ".devtools(false)",
  ".browser_extensions_enabled(false)",
  ".on_new_window(|_, _| NewWindowResponse::Deny)",
  ".on_download(|_, _| false)",
]) {
  if (!designViewNativeSource.includes(required)) {
    violations.push(`app/src-tauri/src/design_view.rs: the isolated design view must keep ${required}`);
  }
}
for (const forbidden of ["initialization_script", "ExecuteScript", "with_webview", ".eval(", "add_capability"]) {
  if (designViewNativeSource.includes(forbidden)) {
    violations.push(`app/src-tauri/src/design_view.rs: the isolated design view must not use ${forbidden}`);
  }
}

const config = JSON.parse(
  await readFile(join(nativeRoot, "tauri.conf.json"), "utf8"),
);
const csp = config?.app?.security?.csp;
if (typeof csp !== "string") {
  violations.push("app/src-tauri/tauri.conf.json: production CSP is missing");
} else {
  for (const forbidden of [
    "'unsafe-eval'",
    "'unsafe-inline'",
    "http://127.0.0.1:*",
    "http://localhost",
    "file:",
  ]) {
    if (csp.includes(forbidden)) {
      violations.push(
        `app/src-tauri/tauri.conf.json: production CSP contains ${forbidden}`,
      );
    }
  }
  if (!csp.includes("connect-src http://ipc.localhost")) {
    violations.push(
      "app/src-tauri/tauri.conf.json: production CSP must permit only Tauri's fixed IPC origin before service negotiation",
    );
  }
  // UI-160: only packaged PDF worker/support assets, never document-selected origins.
  for (const [directive, expected] of [
    ["connect-src", "http://ipc.localhost 'self'"],
    ["worker-src", "'self'"],
    ["media-src", "blob:"],
    ["script-src", "'self'"],
    ["frame-src", "'none'"],
    ["object-src", "'none'"],
  ]) {
    const matches = csp.split(";").map((part) => part.trim()).filter((part) => part.startsWith(`${directive} `));
    if (matches.length !== 1 || matches[0] !== `${directive} ${expected}`) {
      violations.push(`app/src-tauri/tauri.conf.json: unexpected ${directive} preview authority`);
    }
  }
}

const mainWindow = config?.app?.windows?.find((window) => window?.label === "main");
if (mainWindow?.create !== false) {
  violations.push(
    "app/src-tauri/tauri.conf.json: main window must be created by the exact-origin CSP binder",
  );
}
if (
  !nativeSource.includes("main_window::create(") ||
  !mainWindowNativeSource.includes("webview_security::bind_current_service_origin") ||
  !mainWindowNativeSource.includes(".on_web_resource_request(")
) {
  violations.push(
    "app/src-tauri/src/main_window.rs: packaged WebView is missing the exact-origin CSP response binder or its registered creation path",
  );
}

const rendererHtml = await readFile(join(root, "app", "index.html"), "utf8");
for (const forbidden of [
  "'unsafe-eval'",
  "'unsafe-inline'",
  "http://127.0.0.1:*",
  "http://localhost",
  "file:",
]) {
  if (rendererHtml.includes(forbidden)) {
    violations.push(`app/index.html: release HTML CSP contains ${forbidden}`);
  }
}
// Selected videos play only from a local blob. Keep the embedded policy as narrow as the shell's.
const mediaSources = rendererHtml.match(/\bmedia-src\b[^;"]*/gu);
if (mediaSources?.length !== 1 || mediaSources[0] !== "media-src blob:") {
  violations.push("app/index.html: media previews must use blob URLs only");
}
if (!rendererHtml.includes("connect-src http://ipc.localhost")) {
  violations.push(
    "app/index.html: embedded CSP must match the fixed Tauri IPC baseline for exact service-origin binding",
  );
}

const runtimeSource = await readFile(
  join(rendererRoot, "shell", "runtime.ts"),
  "utf8",
);
if (
  runtimeSource.includes("VITE_ORCHESTRA_RUNTIME") ||
  !runtimeSource.includes('"__TAURI_INTERNALS__" in window')
) {
  violations.push(
    "app/src/shell/runtime.ts: packaged Tauri selection must use the runtime marker, not an optional build flag",
  );
}

const workspaceController = await readFile(
  join(rendererRoot, "ui", "AgentTeamWorkspace.tsx"),
  "utf8",
);
const workspaceViews = [
  "FactoryTeamSetup",
  "ContextualWorkspacePane",
  "FactoryWorkspaceChat",
  "FactoryWorkspaceDialogs",
  "FactoryWorkspaceRail",
];
for (const view of workspaceViews) {
  // ADR-064 fixes which component composes these views, not when their module
  // loads. A lazy import inside this controller still renders the view from the
  // single presentation root and still crosses check:ui-reachability, so accept
  // either a static import or a dynamic one.
  const composedStatically = workspaceController.includes(`from "./${view}.js"`);
  const composedLazily = workspaceController.includes(`import("./${view}.js")`);
  if ((!composedStatically && !composedLazily) || !workspaceController.includes(`<${view}`)) {
    violations.push(
      `app/src/ui/AgentTeamWorkspace.tsx: the single workspace controller must compose ${view}`,
    );
  }
}
const contextualWorkspacePane = await readFile(
  join(rendererRoot, "ui", "ContextualWorkspacePane.tsx"),
  "utf8",
);
if (
  !contextualWorkspacePane.includes('"./WorkspaceTabPane.js"') ||
  !contextualWorkspacePane.includes("<WorkspaceTabPane")
) {
  violations.push(
    "app/src/ui/ContextualWorkspacePane.tsx: contextual pane must compose WorkspaceTabPane",
  );
}
// ADR-075 adds only contextual-pane port composition to this controller; its tab state
// remains extracted. Keep a tight guard while accounting for that new boundary wiring.
if (Buffer.byteLength(workspaceController.replaceAll("\r\n", "\n"), "utf8") > 38_000) {
  violations.push(
    "app/src/ui/AgentTeamWorkspace.tsx: workspace controller exceeded the 38 KB orchestration boundary",
  );
}
for (const view of [...workspaceViews, "WorkspaceTabPane"]) {
  const source = await readFile(
    join(rendererRoot, "ui", `${view}.tsx`),
    "utf8",
  );
  for (const forbidden of [
    "../client/",
    "LiveProjectCockpit",
    "new LiveCockpitClient",
    "fetch(",
  ]) {
    if (source.includes(forbidden)) {
      violations.push(
        `app/src/ui/${view}.tsx: presentation pane owns forbidden loading boundary ${forbidden}`,
      );
    }
  }
}

if (violations.length > 0) {
  console.error(violations.join("\n"));
  process.exitCode = 1;
} else {
  console.log(
    "App boundaries valid: browser panes are OS-neutral; native IPC is capability-allowlisted; release CSP is strict.",
  );
}

/** Recursively enumerate the renderer tree for boundary-token checks. */
async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(path)));
    else files.push(path);
  }
  return files;
}

/** Normalize repository-relative paths for platform-independent rule comparisons. */
function slash(value) {
  return value.replaceAll("\\", "/");
}
