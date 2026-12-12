/** List the installed components; installation status appears only when it needs the human's attention. */

import { memo, useEffect, useState } from "react";
import type {
  RuntimeDependencyObservation,
  RuntimeDependenciesPort,
  RuntimeSetupStatus,
} from "../shell/ports.js";
import { FactoryIcon, type FactoryIconName } from "./FactoryWorkspaceShared.js";
import { actionFailureCode, setupFailureText, setupProgressText } from "./agent-tools-setup.js";

interface RuntimeDependencyItem {
  readonly name: string;
  readonly version: string;
  readonly detail?: string;
}

interface RuntimeDependencyGroup {
  readonly id: string;
  readonly title: string;
  readonly icon: FactoryIconName;
  readonly artifact?: string;
  readonly detail: string;
  readonly dependencies: readonly RuntimeDependencyItem[];
}

/** Source-maintained inventory for the settings view; these entries are not discovered from the current installation. */
export const RUNTIME_DEPENDENCY_GROUPS: readonly RuntimeDependencyGroup[] = [
  {
    id: "agent-core",
    title: "Agent core",
    icon: "bot",
    artifact: "agent-core.pack.gz",
    detail: "ACP connectors, protocol libraries, and their pinned Node dependencies. Codex and Claude Code run from your own installs.",
    dependencies: [
      { name: "Codex ACP adapter", version: "1.13.1" },
      { name: "Claude Agent SDK", version: "0.3.280" },
      { name: "Claude Agent ACP adapter", version: "0.81.2" },
      { name: "Muse ACP adapter", version: "0.12.1" },
      { name: "OpenCode", version: "2.0.30" },
      { name: "ACPx", version: "0.13.1" },
      { name: "Agent Client Protocol SDK", version: "1.5.0" },
      { name: "Model Context Protocol SDK", version: "1.32.1" },
      { name: "Zod", version: "4.4.3" },
    ],
  },
  {
    id: "browser",
    title: "Browser automation",
    icon: "preview",
    artifact: "browser.pack.gz",
    detail: "The exact browser, Playwright surface and Chrome DevTools audits used for agent Preview verification.",
    dependencies: [
      { name: "Playwright MCP", version: "0.0.86" },
      { name: "Chrome DevTools MCP", version: "1.14.0", detail: "accessibility and performance audits" },
      { name: "Playwright", version: "1.66.0-alpha-2026-11-18" },
      { name: "Playwright Core", version: "1.66.0-alpha-2026-11-18" },
      { name: "Chromium", version: "159.0.8154.6", detail: "revision 1255" },
      { name: "FFmpeg", version: "1013", detail: "Playwright build revision" },
      { name: "WinLDD", version: "1007", detail: "Playwright build revision" },
    ],
  },
  {
    id: "code-intelligence",
    title: "Code intelligence",
    icon: "code",
    artifact: "code-intelligence.pack.gz",
    detail: "Pinned language-analysis tools and their isolated Python environments.",
    dependencies: [
      { name: "Python", version: "3.13.17" },
      { name: "Serena", version: "1.7.0" },
      { name: "Serena MCP library", version: "1.28.1" },
      { name: "Semgrep", version: "1.188.0" },
      { name: "Semgrep MCP library", version: "1.29.0" },
      { name: "TypeScript", version: "5.9.3" },
      { name: "TypeScript Language Server", version: "5.1.3" },
    ],
  },
  {
    id: "desktop",
    title: "Desktop control",
    icon: "monitor",
    artifact: "desktop.pack.gz",
    detail: "The pinned Windows desktop tools agents use to inspect and operate native apps.",
    dependencies: [
      { name: "Python", version: "3.13.17" },
      { name: "Windows-MCP", version: "0.8.5", detail: "release v0.8.5, commit 30c1472f" },
      { name: "FastMCP", version: "4.1.3" },
      { name: "MCP library", version: "2.2.0" },
      { name: "DXcam", version: "0.3.0" },
      { name: "UI Automation access", version: "bundled", detail: "inside the Windows-MCP wheel" },
    ],
  },
  {
    id: "bundled",
    title: "Bundled runtime",
    icon: "settings",
    detail: "Orchestra's private and agent Node executables.",
    dependencies: [{ name: "Node.js", version: "22.23.1" }],
  },
] as const;

/** Observe installation status once per supplied port, then follow the native setup (ADR-329); the pack list below is the rest of the page. */
function SettingsRuntimeDependenciesView({
  runtimeDependencies,
  matchingPacks,
}: {
  readonly runtimeDependencies?: RuntimeDependenciesPort;
  readonly matchingPacks?: readonly string[];
}) {
  const [observation, setObservation] = useState<RuntimeDependencyObservation>();
  const [observationFailed, setObservationFailed] = useState(false);
  const [setup, setSetup] = useState<RuntimeSetupStatus>({ state: "idle" });
  const [actionFailure, setActionFailure] = useState<string>();

  useEffect(() => {
    setSetup({ state: "idle" });
    setActionFailure(undefined);
    if (runtimeDependencies === undefined) return;
    let active = true;
    let eventObserved = false;
    let observationGeneration = 0;
    const observe = () => {
      const requested = ++observationGeneration;
      void runtimeDependencies.observe().then((next) => {
        if (active && requested === observationGeneration) { setObservation(next); setObservationFailed(false); }
      }).catch(() => {
        if (active && requested === observationGeneration) setObservationFailed(true);
      });
    };
    observe();
    // ADR-329: follow first-launch installation and repairs; a finished install is observed again.
    const unsubscribe = runtimeDependencies.subscribe?.((next) => {
      if (!active) return;
      eventObserved = true;
      setSetup(next);
      setActionFailure(undefined);
      if (next.state === "installed") observe();
    });
    void runtimeDependencies.status?.().then((next) => {
      if (active && !eventObserved) setSetup(next);
    }).catch(() => undefined);

    return () => { active = false; unsubscribe?.(); };
  }, [runtimeDependencies]);

  /** Start the human's choice; a refusal shows its plain reason here. */
  const act = (action: () => Promise<unknown>) => {
    setActionFailure(undefined);
    void action().catch((error: unknown) => setActionFailure(setupFailureText(actionFailureCode(error))));
  };
  const install = runtimeDependencies?.install;
  const installFromFolder = runtimeDependencies?.installFromFolder;
  const choices = (installLabel: string) => <div className="settings-runtime-dependencies__actions">
    {install !== undefined && <button type="button" onClick={() => act(() => install())}>{installLabel}</button>}
    {installFromFolder !== undefined && <button type="button" onClick={() => act(() => installFromFolder())}>Use downloaded packs…</button>}
  </div>;

  // Status shows only when it needs attention.
  const state = setup.state === "running" ? "running" : setup.state === "failed" ? "failed" : observation === undefined
    ? observationFailed ? "unavailable" : "checking"
    : observation.state === "installed" ? "installed" : observation.state === "installing" ? "running" : "missing";
  return (
    <section className="settings-runtime-dependencies" aria-label="Installed components">
      {state === "running" && <p className="settings-runtime-dependencies__status" role="status">
        Installing agent tools…{setup.state === "running" ? ` ${setupProgressText(setup)}` : ""}
      </p>}
      {state === "unavailable" && <p className="settings-runtime-dependencies__status" role="status">Installation status unavailable.</p>}
      {state === "failed" && setup.state === "failed" && (
        <div className="settings-runtime-dependencies__repair" role="alert">
          <p>Agent tools couldn’t be installed. {actionFailure ?? setupFailureText(setup.code)}</p>
          {choices("Try again")}
        </div>
      )}
      {state === "missing" && (
        <div className="settings-runtime-dependencies__repair" role="alert">
          <p>Agent tools aren’t installed yet.{actionFailure === undefined ? "" : ` ${actionFailure}`}</p>
          {choices("Install agent tools")}
        </div>
      )}
      <div className="settings-runtime-dependencies__packs">
        {RUNTIME_DEPENDENCY_GROUPS.map((group) => (
          <details
            className="settings-runtime-dependencies__pack"
            key={group.id}
            open={matchingPacks?.includes(group.id)}
          >
            <summary title={group.artifact === undefined ? group.detail : `${group.detail} Installer artifact: ${group.artifact}.`}>
              <span className="settings-runtime-dependencies__pack-icon">
                <FactoryIcon name={group.icon} size={18} />
              </span>
              <span className="settings-runtime-dependencies__pack-copy">
                <strong id={`settings-runtime-dependencies-${group.id}`}>{group.title}</strong>
              </span>
              <span className="settings-runtime-dependencies__pack-meta">
                {group.dependencies.length} {group.dependencies.length === 1 ? "component" : "components"}
              </span>
              <FactoryIcon name="chevronDown" size={16} />
            </summary>
            <div className="settings-runtime-dependencies__pack-detail">
              <DependencyList dependencies={group.dependencies} />
            </div>
          </details>
        ))}
      </div>
      {state === "installed" && install !== undefined && <div className="settings-runtime-dependencies__actions">
        <button type="button" title="Check every agent tool file again and replace anything missing or damaged."
          onClick={() => act(() => install())}>Repair agent tools</button>
        {actionFailure !== undefined && <span role="alert">{actionFailure}</span>}
      </div>}
    </section>
  );
}

/** Render component names and versions; a component's note is its row's tooltip. Nothing probes installed packages. */
function DependencyList({
  dependencies,
}: {
  readonly dependencies: readonly RuntimeDependencyItem[];
}) {
  return (
    <dl className="settings-runtime-dependencies__list">
      {dependencies.map((dependency) => (
        <div key={`${dependency.name}-${dependency.version}`} {...(dependency.detail === undefined ? {} : { title: dependency.detail })}>
          <dt>{dependency.name}</dt>
          <dd>
            <code>{dependency.version}</code>
          </dd>
        </div>
      ))}
    </dl>
  );
}

export const SettingsRuntimeDependencies = memo(SettingsRuntimeDependenciesView);
