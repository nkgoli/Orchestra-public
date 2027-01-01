/** Compose capability-dependent settings panels over shared HTTP clients and native credential/save ports. */

import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import type { ScopeDescriptor } from "../core/scope.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { SettingsDataOperations } from "./SettingsDataOperations.js";
import { ProjectArchiveClient } from "../client/project-archive.js";
import { SettingsProjectBackup, SettingsProjectStorage, type SettingsArchiveControls } from "./SettingsProjectStorage.js";
import { useAppearance } from "./appearance.js";
import { motionChoices, useMotionPreference, type MotionChoice } from "./journey-motion-preference.js";
import type { RemoteWorkerClientPort } from "../client/remote-workers.js";
import { SettingsRemoteWorkers } from "./SettingsRemoteWorkers.js";
import { settingsProviderAccountClient } from "../client/provider-accounts.js";
import type {
  ConnectionBootstrap,
  DiagnosticsPort,
  KeychainPort,
  ProjectWorkspaceSelectionPort,
  RuntimeDependenciesPort,
} from "../shell/ports.js";
import { SettingsProviderAccounts, type SettingsProviderAccountsProps } from "./SettingsProviderAccounts.js";
import { SettingsMcpConnections } from "./SettingsMcpConnections.js";
import { McpConnectionClient } from "../client/mcp-connections.js";
import { TaskUsageClient } from "../client/task-usage.js";
import { SettingsProjectBudget } from "./SettingsProjectBudget.js";
import { SettingsTokenBudget } from "./SettingsTokenBudget.js";
import { LimitSettingsClient } from "../client/limit-settings.js";
import { SettingsLimits } from "./SettingsLimits.js";
import { SupportBundleClient } from "../client/support-bundles.js";
import { SettingsSupportBundle } from "./SettingsSupportBundle.js";
import { RUNTIME_DEPENDENCY_GROUPS, SettingsRuntimeDependencies } from "./SettingsRuntimeDependencies.js";
import { ProjectGitHubClient } from "../client/project-github.js";
import { SettingsProjectGitHub } from "./SettingsProjectGitHub.js";
import { ProjectGitUpstreamClient } from "../client/project-git-upstream.js";
import { SettingsProjectGitSource } from "./SettingsProjectGitSource.js";
import { SettingsProjectChecks } from "./SettingsProjectChecks.js";
import { ProjectChecksClient } from "../client/project-checks.js";
import { SettingsAgentTools } from "./SettingsAgentTools.js";
import { SettingsToolApprovals } from "./SettingsToolApprovals.js";
import { ProjectAgentToolsClient } from "../client/agent-tools.js";
import { RemoteChatAccessClient } from "../client/remote-chat-access.js";
import { SettingsPhoneAccess } from "./SettingsPhoneAccess.js";
import { SelectionSheet } from "./SelectionSheet.js";
import { SettingsCategoryIcon } from "./settings-icons.js";
import "./settings-workspace.css";
import "./settings-panels.css";

export interface FactoryWorkspaceSettingsProps {
  readonly archiveControls?: SettingsArchiveControls;
  readonly initialProvider?: SettingsProviderAccountsProps["initialProvider"];
  readonly initialTab?: "personalization" | "general" | "data-support" | "agents" | "mcp" | "phone" | "token-budget";
  readonly scope?: ScopeDescriptor;
  readonly onChooseImportFile: (() => void) | undefined;
  readonly onClose: () => void;
  readonly remoteWorkers?: RemoteWorkerClientPort;
  readonly onRemoteWorkersChanged?: () => void;
  readonly providerAccountBootstrap?: ConnectionBootstrap;
  readonly keychain?: KeychainPort;
  readonly mcpBrowser?: import("../shell/ports.js").ShellPorts["mcpBrowser"];
  readonly diagnostics?: DiagnosticsPort;
  readonly runtimeDependencies?: RuntimeDependenciesPort;
  readonly onSelectProjectWorkspace?: ProjectWorkspaceSelectionPort["select"];
}

type SettingsTabId =
  | "general"
  | "personalization"
  | "agents"
  | "mcp"
  | "token-budget"
  | "limits"
  | "remote-machines"
  | "checks"
  | "own-tools"
  | "tool-approvals"
  | "github"
  | "phone"
  | "data-support";

/** P10SETTINGSDESIGN-01: device choices, agents and their limits, the current project's settings, then the application itself. */
const SETTINGS_GROUPS = ["Personal", "Agents & tools", "Project", "Application"] as const;

interface SettingsTab {
  readonly id: SettingsTabId;
  readonly label: string;
  readonly group: typeof SETTINGS_GROUPS[number];
  readonly summary: string;
  readonly searchTerms: string;
}

const EMPTY_BACKUPS = [] as const;

/** Compare the schema labels lexically for the currently unwired backup panel; this is not semantic-version parsing. */
const compareSchemaVersions = (left: string, right: string): number =>
  left.localeCompare(right);

/** Native modality makes the app inert; keep Tab at the visible dialog's edges as well. */
function keepSettingsTabFocus(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.key !== "Tab" || event.defaultPrevented || !(event.target instanceof Element)) return;
  const dialog = event.target.closest("dialog");
  if (dialog === null) return;
  const candidates = [...dialog.querySelectorAll<HTMLElement>(
    "button, input, select, textarea, summary, a[href], [tabindex]",
  )].filter((element) => element.tabIndex >= 0 && !element.matches(":disabled")
    && element.closest("[hidden], [inert]") === null && element.getClientRects().length > 0);
  const stops = candidates.filter((element) => {
    if (!(element instanceof HTMLInputElement) || element.type !== "radio" || element.name === "") return true;
    const group = candidates.filter((candidate): candidate is HTMLInputElement =>
      candidate instanceof HTMLInputElement && candidate.type === "radio"
      && candidate.name === element.name && candidate.form === element.form);
    return element === (group.find((candidate) => candidate.checked) ?? group[0]);
  });
  const first = stops[0];
  const last = stops.at(-1);
  if (first === undefined || last === undefined) return;
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

/** A miniature of the workspace, drawn in the same coordinates for both halves of Match system. */
function ThemePreviewSketch() {
  return <svg viewBox="0 0 220 142" focusable="false" aria-hidden="true">
    <path fill="var(--preview-hills)" d="M0 46Q46 70 120 38T220 4V142H0Z" />
    <path fill="var(--preview-forest)" d="M0 119Q58 74 126 97T220 66V142H0Z" />
    <g className="factory-settings__preview-window">
      <rect x="20" y="20" width="180" height="104" rx="7" fill="var(--preview-page)" />
      <path d="M27 20H65V124H27Q20 124 20 117V27Q20 20 27 20" fill="var(--preview-rail)" />
      <g fill="var(--preview-rail-ink)" opacity=".5">
        <circle cx="29" cy="29" r="1.7" /><circle cx="35" cy="29" r="1.7" /><circle cx="41" cy="29" r="1.7" />
      </g>
      <rect x="25" y="41" width="35" height="10" rx="3" fill="var(--preview-selection)" />
      <path d="M30 46H53M30 58H49M30 69H52M30 80H46" stroke="var(--preview-rail-ink)" strokeWidth="2.5" strokeLinecap="round" opacity=".54" />
      <rect x="125" y="33" width="63" height="16" rx="6" fill="var(--preview-tint)" />
      <circle cx="82" cy="62" r="5" fill="var(--preview-accent)" />
      <path d="M82 58Q82 62 78 62Q82 62 82 66Q82 62 86 62Q82 62 82 58" fill="var(--preview-page)" />
      <g stroke="var(--preview-ink)" strokeLinecap="round" strokeWidth="3">
        <path d="M94 62H131" />
        <path d="M133 41H173M94 71H179M94 79H154" opacity=".44" />
      </g>
      <rect x="77" y="94" width="111" height="19" rx="6" fill="var(--preview-page)" stroke="var(--preview-tint)" />
      <path d="M83 104H89M86 101V107" stroke="var(--preview-ink)" />
      <circle cx="178" cy="103.5" r="5" fill="var(--preview-ink)" />
      <path d="M178 106V101M176 103L178 101L180 103" stroke="var(--preview-page)" fill="none" />
    </g>
  </svg>;
}

/**
 * The one Settings destination reachable from the approved workspace root.
 *
 * Capability-gated categories retain their exact transports. Local-data actions
 * remain disabled until wired; unavailable support export is explained explicitly.
 */
function FactoryWorkspaceSettingsView({
  archiveControls,
  initialTab = "personalization",
  initialProvider,
  scope,
  onChooseImportFile,
  onClose,
  remoteWorkers,
  onRemoteWorkersChanged,
  providerAccountBootstrap,
  keychain,
  mcpBrowser,
  diagnostics,
  runtimeDependencies,
  onSelectProjectWorkspace,
}: FactoryWorkspaceSettingsProps) {
  const { appearance, setAppearance } = useAppearance();
  const [motion, setMotion] = useMotionPreference();
  const providerAccounts = useMemo(
    () => providerAccountBootstrap === undefined
      ? undefined
      : settingsProviderAccountClient(providerAccountBootstrap),
    [providerAccountBootstrap],
  );
  const supportBundles = useMemo(
    () => providerAccountBootstrap === undefined
      ? undefined
      : new SupportBundleClient(providerAccountBootstrap),
    [providerAccountBootstrap],
  );
  const projectGitHub = useMemo(
    () => providerAccountBootstrap === undefined ? undefined : new ProjectGitHubClient(providerAccountBootstrap),
    [providerAccountBootstrap],
  );
  const projectGitUpstream = useMemo(
    () => providerAccountBootstrap === undefined ? undefined : new ProjectGitUpstreamClient(providerAccountBootstrap),
    [providerAccountBootstrap],
  );
  const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab);
  const mcpConnections = useMemo(() => providerAccountBootstrap === undefined ? undefined : new McpConnectionClient(providerAccountBootstrap), [providerAccountBootstrap]);
  const tokenBudget = useMemo(() => providerAccountBootstrap === undefined ? undefined : new TaskUsageClient(providerAccountBootstrap), [providerAccountBootstrap]);
  const storage = useMemo(() => providerAccountBootstrap === undefined ? undefined : new ProjectArchiveClient(providerAccountBootstrap), [providerAccountBootstrap]);
  const limitSettings = useMemo(() => providerAccountBootstrap === undefined ? undefined : new LimitSettingsClient(providerAccountBootstrap), [providerAccountBootstrap]);
  const projectChecks = useMemo(() => providerAccountBootstrap === undefined ? undefined : new ProjectChecksClient(providerAccountBootstrap), [providerAccountBootstrap]);
  const agentTools = useMemo(() => providerAccountBootstrap === undefined ? undefined : new ProjectAgentToolsClient(providerAccountBootstrap), [providerAccountBootstrap]);
  const phoneAccess = useMemo(() => providerAccountBootstrap === undefined ? undefined : new RemoteChatAccessClient(providerAccountBootstrap), [providerAccountBootstrap]);
  const [searchQuery, setSearchQuery] = useState("");
  const categoryPicker = useRef<HTMLSelectElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const contentPane = useRef<HTMLDivElement>(null);
  const tabElements = useRef<Array<HTMLButtonElement | null>>([]);
  const hasAgentSettings = providerAccounts !== undefined;
  const hasRemoteSettings = remoteWorkers !== undefined;
  // The array order is the visible and keyboard order, so it follows SETTINGS_GROUPS.
  const tabs = useMemo<readonly SettingsTab[]>(() => [
    {
      id: "personalization",
      label: "Personalization",
      group: "Personal",
      summary: "Choose your editor theme and project activity animation on this device.",
      searchTerms: `personalization appearance editor theme graphite paper light dark mode colors system motion animations ${motionChoices.map(choice => choice.label).join(" ")}`,
    },
    ...(hasAgentSettings
      ? [{
          id: "agents",
          label: "Agents",
          group: "Agents & tools",
          summary: "Connect your AI providers and manage their models.",
          searchTerms: "agents providers accounts ollama cloud api key acp local models default runtime installed tools codex claude openrouter copilot muse",
        } satisfies SettingsTab, { id: "mcp", label: "MCP", group: "Agents & tools",
          summary: "Choose which servers provide tools to your agents.", searchTerms: "mcp tools servers connections endpoint http components providers memory desktop supabase render oauth api key" } satisfies SettingsTab,
        { id: "token-budget", label: "Token budget", group: "Agents & tools",
          summary: "Set a shared project budget and per-execution limits.", searchTerms: "project token budget limit usage spend spending dollar usd cost reset pause continue model requests turns" } satisfies SettingsTab,
        // ADR-327: retries, timeouts, sizes and context the human may adjust.
        { id: "limits", label: "Limits", group: "Agents & tools",
          summary: "Adjust retries, timeouts, file sizes and context limits.",
          searchTerms: "limits tokens budget model requests retries timeout time size attachments context subagents parallel turns preview git logs limits.json" } satisfies SettingsTab]
      : []),
    ...(hasRemoteSettings
      ? [{
          id: "remote-machines",
          label: "Remote machines",
          group: "Agents & tools",
          summary: "Use agents from another Orchestra computer or share this one.",
          searchTerms: "remote machines computers pairing sharing workers",
        } satisfies SettingsTab]
      : []),
    // ADR-346: the MCP servers and connectors Codex and Claude bring from their own settings, per project.
    ...(hasAgentSettings
      ? [{ id: "own-tools", label: "Own tools", group: "Project",
          summary: "Choose which of your agents’ own tools they can use in this project.",
          searchTerms: "own tools mcp servers connectors plugins allow block claude codex agents" } satisfies SettingsTab,
        { id: "tool-approvals", label: "Tool approvals", group: "Project",
          summary: "Control automatic approvals for tools used during Tasks.",
          searchTerms: "approve for me approve for this project auto-approval permissions prompts allow deny automatic" } satisfies SettingsTab]
      : []),
    // ADR-344: the commands that run on every submitted result of the current project.
    {
      id: "checks",
      label: "Checks",
      group: "Project",
      summary: "Set engineering standards for coding work and choose commands to run on each submitted result.",
      searchTerms: "checks tests lint build commands quality gates hold merge ci verify project documentation observability logging regression auto-format autoformat formatting formatter self-review suggested checks",
    },
    {
      id: "github",
      label: "Project GitHub",
      group: "Project",
      summary: "Inspect the local Git source and connect the current project to GitHub.",
      searchTerms: "github project repository local source upstream reconnect folder issues pull requests protected token connection",
    },
    // ADR-368: the server address and key for using the project chat from a phone.
    ...(phoneAccess !== undefined
      ? [{ id: "phone", label: "Phone access", group: "Application",
          summary: "Use the project chat from your phone through your own Orchestra server.",
          searchTerms: "phone mobile chat server gateway pairing qr code key away from computer" } satisfies SettingsTab]
      : []),
    {
      id: "general",
      label: "General",
      group: "Application",
      summary: "Check bundled tool versions and manage installation.",
      searchTerms: "general application dependencies versions runtime packs installed tools components repair",
    },
    {
      id: "data-support",
      label: "Data & support",
      group: "Application",
      summary: "Manage project data and export diagnostics for support.",
      searchTerms: "data support backup restore import export diagnostics disk storage usage archive cleanup checkouts",
    },
  ], [hasAgentSettings, hasRemoteSettings, phoneAccess]);
  const searchWords = useMemo(() => searchQuery.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean), [searchQuery]);
  // Find a bundled tool by name or version without a new inventory read.
  const matchingPacks = useMemo(() => searchWords.length === 0 ? [] : RUNTIME_DEPENDENCY_GROUPS
    .filter((group) => group.dependencies.some((item) => {
      const text = `${group.title} ${item.name} ${item.version}`.toLocaleLowerCase();
      return searchWords.every((word) => text.includes(word));
    })).map((group) => group.id), [searchWords]);
  const visibleTabs = useMemo(() => searchWords.length === 0 ? tabs : tabs.filter((tab) => {
    if (tab.id === "general" && matchingPacks.length > 0) return true;
    const text = `${tab.label} ${tab.summary} ${tab.searchTerms}`.toLocaleLowerCase();
    return searchWords.every((word) => text.includes(word));
  }), [matchingPacks, searchWords, tabs]);
  const groups = SETTINGS_GROUPS.map(group => ({ group, items: visibleTabs.filter(tab => tab.group === group) }));
  const active = tabs.find((tab) => tab.id === activeTab) ?? tabs[0]!;

  useEffect(() => {
    if (contentPane.current !== null) contentPane.current.scrollTop = 0;
  }, [active.id]);

  useEffect(() => {
    tabElements.current[tabs.indexOf(active)]?.scrollIntoView?.({ block: "nearest" });
  }, [active, tabs, visibleTabs]);

  useEffect(() => {
    if (visibleTabs.length > 0 && !visibleTabs.some((tab) => tab.id === activeTab)) {
      setActiveTab(visibleTabs[0]!.id);
    }
  }, [activeTab, visibleTabs]);

  /** Move focus and selection among the categories currently visible under the settings search. */
  const selectAdjacentTab = (
    event: KeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ): void => {
    let nextIndex: number | undefined;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % visibleTabs.length;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + visibleTabs.length) % visibleTabs.length;
    }
    if (event.key === "Home") nextIndex = 0;
    if (event.key === "End") nextIndex = visibleTabs.length - 1;
    if (nextIndex === undefined) return;
    event.preventDefault();
    const next = visibleTabs[nextIndex];
    if (next === undefined) return;
    setActiveTab(next.id);
    tabElements.current[tabs.findIndex((tab) => tab.id === next.id)]?.focus();
  };

  return (
    <div onKeyDown={(event) => {
      if (!event.defaultPrevented && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        event.stopPropagation();
        // Category search can unmount an editor. Prefer its own filter while editing.
        const pane = contentPane.current;
        const local = event.target instanceof Element && pane?.contains(event.target)
          ? pane.querySelector<HTMLInputElement>("[data-settings-find]")
          : null;
        const search = local ?? searchInput.current;
        search?.focus();
        search?.select();
        return;
      }
      keepSettingsTabFocus(event);
    }}>
    <SelectionSheet title="Settings" className="factory-settings-sheet" onClose={onClose}>
      <section
        className="factory-dialog factory-settings factory-settings--refined"
      >
        <aside className="factory-settings__sidebar">
          <button className="factory-settings__back" type="button" aria-keyshortcuts="Escape" onClick={onClose} data-sheet-autofocus>
            <FactoryIcon name="arrowLeft" size={15} />
            <span>Back to app</span>
            <kbd aria-hidden="true">Esc</kbd>
          </button>
          <div className="factory-settings__brand">
            <h1 id="factory-settings-title">Settings</h1>
          </div>
          <label className="factory-settings__search">
            <FactoryIcon name="search" size={14} />
            <span className="sr-only">Search categories</span>
            <input
              ref={searchInput}
              type="search"
              value={searchQuery}
              placeholder="Find a setting"
              aria-keyshortcuts="Control+f Meta+f"
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Escape" && searchQuery.length > 0) {
                  event.preventDefault();
                  event.stopPropagation();
                  setSearchQuery("");
                } else if ((event.key === "ArrowDown" || event.key === "Enter") && visibleTabs.length > 0) {
                  event.preventDefault();
                  const picker = categoryPicker.current;
                  if (picker && picker.getClientRects().length > 0) picker.focus();
                  else tabElements.current[tabs.indexOf(active)]?.focus();
                }
              }}
            />
            {!searchQuery && <kbd aria-hidden="true">Ctrl F</kbd>}
          </label>
          <span className="sr-only" role="status">
            {searchWords.length > 0 && visibleTabs.length > 0 && `${visibleTabs.length} matching ${visibleTabs.length === 1 ? "category" : "categories"}`}
          </span>
          {visibleTabs.length > 0 && <>
          <select
            ref={categoryPicker}
            aria-label="Settings category"
            className="factory-settings__category-picker"
            value={active.id}
            onChange={(event) => {
              const selected = visibleTabs.find((tab) => tab.id === event.target.value);
              if (selected) setActiveTab(selected.id);
            }}
          >
            {groups.map(({ group, items }) => items.length > 0 && <optgroup key={group} label={group}>
              {items.map(tab => <option key={tab.id} value={tab.id}>{tab.label}</option>)}
            </optgroup>)}
          </select>
          <nav
            className="factory-settings__tabs"
            role="tablist"
            aria-label="Settings categories"
            aria-orientation="vertical"
          >
            {groups.map(({ group, items: groupTabs }, groupIndex) => {
              if (groupTabs.length === 0) return null;
              const groupId = `factory-settings-group-${groupIndex}`;
              // A tab list holds only tabs: the group's heading shows, and each of its tabs carries it as its description.
              return <div className="factory-settings__nav-group" key={group}>
                <span className="factory-settings__tab-group" id={groupId} aria-hidden="true">{group}</span>
                {groupTabs.map((tab) => {
                  const index = tabs.findIndex(({ id }) => id === tab.id);
                  return (
                  <button
                    key={tab.id}
                    ref={(element) => { tabElements.current[index] = element; }}
                    id={`factory-settings-tab-${tab.id}`}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === tab.id}
                    aria-controls={`factory-settings-panel-${tab.id}`}
                    aria-describedby={groupId}
                    tabIndex={activeTab === tab.id ? 0 : -1}
                    onClick={() => setActiveTab(tab.id)}
                    onKeyDown={(event) => selectAdjacentTab(event, visibleTabs.indexOf(tab))}
                  >
                    <SettingsCategoryIcon name={tab.id} />
                    <span>{tab.label}</span>
                  </button>
                  );
                })}
              </div>;
            })}
          </nav>
          </>}
        </aside>
        <div className="factory-settings__content" ref={contentPane}>
          <div className="factory-settings__content-inner">
            {visibleTabs.length === 0 ? (
              <section className="factory-settings__no-results" aria-live="polite">
                <FactoryIcon name="search" size={20} />
                <h2>No categories found</h2>
                <p>Try a theme, tool name or category, such as “dark mode” or “backups”.</p>
                <button type="button" onClick={() => { setSearchQuery(""); searchInput.current?.focus(); }}>Clear search</button>
              </section>
            ) : (
              <>
            <header className="factory-settings__page-header">
              <span className="factory-settings__page-group">{active.group === "Project" && scope !== undefined ? `Project · ${scope.projectName}` : active.group}</span>
              <h2>{active.label}</h2>
              <p>{active.summary}</p>
            </header>
          {activeTab === "personalization" && (
            <div
              id="factory-settings-panel-personalization"
              className="factory-settings__panel"
              role="tabpanel"
              aria-labelledby="factory-settings-tab-personalization"
            >
            <section
              className="factory-settings__appearance"
              aria-labelledby="factory-settings-appearance-title"
            >
              <h3 id="factory-settings-appearance-title">Editor theme</h3>
              <div
                className="factory-settings__theme-options"
                role="radiogroup"
                aria-labelledby="factory-settings-appearance-title"
              >
                {([
                  ["graphite", "Graphite", "Charcoal and white"],
                  ["paper", "Paper", "Warm ivory, serif replies"],
                  ["dark", "Dark", "Charcoal, slate and lilac"],
                  ["system", "Match system", "Follows your device"],
                ] as const).map(([theme, label, description]) => <label className="factory-settings__theme-card" key={theme}>
                  <input
                    type="radio"
                    name="orchestra-appearance"
                    value={theme}
                    aria-label={label}
                    aria-describedby={`factory-theme-description-${theme}`}
                    checked={appearance === theme}
                    onChange={() => setAppearance(theme)}
                  />
                  <span className="factory-settings__theme-preview" data-preview-theme={theme === "system" ? "graphite" : theme} aria-hidden="true">
                    <ThemePreviewSketch />
                    {/* Match system shows both palettes, split on a diagonal. */}
                    {theme === "system" && <span className="factory-settings__theme-preview factory-settings__theme-preview--half" data-preview-theme="dark">
                      <ThemePreviewSketch />
                    </span>}
                  </span>
                  <span className="factory-settings__theme-caption">
                    <span><strong>{label}</strong><small id={`factory-theme-description-${theme}`}>{description}</small></span>
                    <span className="factory-settings__theme-check" aria-hidden="true"><FactoryIcon name="check" size={13} /></span>
                  </span>
                </label>)}
              </div>
              <p className="factory-settings__theme-note">Graphite is the default. Your choice applies immediately to all projects on this device.</p>
            </section>
            <section className="settings-row" aria-labelledby="factory-settings-motion-title">
              <div className="settings-row__text">
                <h3 id="factory-settings-motion-title"><label htmlFor="factory-settings-motion">Project activity animation</label></h3>
                <p id="factory-settings-motion-help" className="settings-row__help">
                  Automatic uses Summit lift for 3D models, Star courier for games, Projection booth for videos and Neural spark for other projects.
                  {" "}Off stops these animations in every project, even those with their own choice.
                </p>
              </div>
              <select id="factory-settings-motion" aria-describedby="factory-settings-motion-help"
                value={motion} onChange={event => setMotion(event.currentTarget.value as MotionChoice)}>
                {motionChoices.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
              </select>
            </section>
            </div>
          )}
          {activeTab === "general" && (
            <div
              id="factory-settings-panel-general"
              className="factory-settings__panel factory-settings__panel--general"
              role="tabpanel"
              aria-labelledby="factory-settings-tab-general"
            >
              <SettingsRuntimeDependencies runtimeDependencies={runtimeDependencies} matchingPacks={matchingPacks} />
            </div>
          )}
          {activeTab === "token-budget" && tokenBudget && <div id="factory-settings-panel-token-budget" className="factory-settings__panel" role="tabpanel" aria-labelledby="factory-settings-tab-token-budget">
            {scope && providerAccountBootstrap && <SettingsProjectBudget key={`${providerAccountBootstrap.instanceId}:${scope.projectId}`}
              client={tokenBudget} scope={scope} />}
            <SettingsTokenBudget client={tokenBudget} />
          </div>}
          {activeTab === "limits" && limitSettings && <div id="factory-settings-panel-limits" className="factory-settings__panel" role="tabpanel" aria-labelledby="factory-settings-tab-limits">
            <SettingsLimits client={limitSettings} {...(tokenBudget ? { tokenBudget } : {})} />
          </div>}
          {activeTab === "phone" && phoneAccess && <div id="factory-settings-panel-phone" className="factory-settings__panel" role="tabpanel" aria-labelledby="factory-settings-tab-phone">
            <SettingsPhoneAccess client={phoneAccess} {...(keychain ? { keychain } : {})} />
          </div>}
          {activeTab === "mcp" && mcpConnections && <div id="factory-settings-panel-mcp" className="factory-settings__panel" role="tabpanel" aria-labelledby="factory-settings-tab-mcp">
            <SettingsMcpConnections client={mcpConnections} {...(mcpBrowser ? { mcpBrowser } : {})} {...(keychain ? { keychain } : {})} />
          </div>}
          {activeTab === "own-tools" && (
            <div id="factory-settings-panel-own-tools" className="factory-settings__panel" role="tabpanel" aria-labelledby="factory-settings-tab-own-tools">
              {scope === undefined ? <section className="factory-settings__unavailable"><h3>Own tools</h3><p>Select a project to choose which of the agents&apos; own tools it allows.</p></section>
                : <SettingsAgentTools scope={scope} {...(agentTools === undefined ? {} : { client: agentTools })} />}
            </div>
          )}
          {activeTab === "tool-approvals" && providerAccountBootstrap !== undefined && (
            <div id="factory-settings-panel-tool-approvals" className="factory-settings__panel" role="tabpanel" aria-labelledby="factory-settings-tab-tool-approvals">
              {scope === undefined ? <section className="factory-settings__unavailable"><h3>Tool approvals</h3><p>Select a project to manage tool approvals.</p></section>
                : <SettingsToolApprovals key={`${providerAccountBootstrap.instanceId}:${scope.projectId}`} scope={scope} bootstrap={providerAccountBootstrap} />}
            </div>
          )}
          {hasAgentSettings && activeTab === "agents" && (
            <div
              id="factory-settings-panel-agents"
              className="factory-settings__panel factory-settings__panel--agents"
              role="tabpanel"
              aria-labelledby="factory-settings-tab-agents"
            >
              {providerAccounts === undefined || keychain === undefined ? (
                <section className="factory-settings__unavailable"><h3>Provider accounts</h3><p>Managing accounts requires access to the desktop credential store.</p></section>
              ) : (
                <SettingsProviderAccounts
                  client={providerAccounts}
                  initialProvider={initialProvider}
                  keychain={keychain}
                />
              )}
            </div>
          )}
          {remoteWorkers !== undefined && activeTab === "remote-machines" && (
            <div
              id="factory-settings-panel-remote-machines"
              className="factory-settings__panel"
              role="tabpanel"
              aria-labelledby="factory-settings-tab-remote-machines"
            >
              <SettingsRemoteWorkers
                client={remoteWorkers}
                {...(onRemoteWorkersChanged === undefined
                  ? {}
                  : { onWorkersChanged: onRemoteWorkersChanged })}
              />
            </div>
          )}
          {activeTab === "checks" && (
            <div id="factory-settings-panel-checks" className="factory-settings__panel" role="tabpanel" aria-labelledby="factory-settings-tab-checks">
              {scope === undefined ? <section className="factory-settings__unavailable"><h3>Checks</h3><p>Select a project to set its checks.</p></section>
                : <SettingsProjectChecks scope={scope} {...(projectChecks === undefined ? {} : { client: projectChecks })} />}
            </div>
          )}
          {activeTab === "github" && (
            <div id="factory-settings-panel-github" className="factory-settings__panel" role="tabpanel" aria-labelledby="factory-settings-tab-github">
              {scope === undefined ? <section className="factory-settings__unavailable"><h3>Project GitHub</h3><p>Select a project to manage its GitHub connection.</p></section>
                : <>
                  <SettingsProjectGitSource scope={scope} {...(projectGitUpstream === undefined ? {} : { client: projectGitUpstream })}
                    {...(onSelectProjectWorkspace === undefined ? {} : { onSelectProjectWorkspace })} />
                  <SettingsProjectGitHub scope={scope} {...(projectGitHub === undefined ? {} : { client: projectGitHub })} {...(keychain === undefined ? {} : { keychain })} />
                </>}
            </div>
          )}
          {activeTab === "data-support" && (
            <div
              id="factory-settings-panel-data-support"
              className="factory-settings__panel"
              role="tabpanel"
              aria-labelledby="factory-settings-tab-data-support"
            >
            {supportBundles !== undefined && diagnostics?.saveSupportBundle !== undefined
              ? <SettingsSupportBundle client={supportBundles} diagnostics={diagnostics} />
              : <section className="factory-settings__unavailable">
                  <h3>Support bundles</h3>
                  <p>Export requires a connected service and desktop save support.</p>
                </section>}
            {scope === undefined ? (
              archiveControls !== undefined
                ? <div className="settings-data"><SettingsProjectBackup controls={archiveControls} onClose={onClose} /></div>
                : <section className="factory-settings__unavailable">
                <h3>Project data</h3>
                <p>Select a project to manage its backups, definition, or deletion.</p>
              </section>
            ) : (
              <SettingsDataOperations
                key={[providerAccountBootstrap?.instanceId, scope.projectId, scope.authorizationGeneration].join("|")}
                projectStorage={storage && <SettingsProjectStorage client={storage} scope={scope} />}
                projectBackup={archiveControls && <SettingsProjectBackup controls={archiveControls} scope={scope} onClose={onClose} />}
                backups={EMPTY_BACKUPS}
                serviceSchemaVersion="1"
                compareSchema={compareSchemaVersions}
                scope={scope}
                {...(onChooseImportFile === undefined
                  ? {}
                  : { onChooseImportFile })}
              />
            )}
            </div>
          )}
              </>
            )}
          </div>
        </div>
      </section>
    </SelectionSheet>
    </div>
  );
}

export const FactoryWorkspaceSettings = memo(FactoryWorkspaceSettingsView);
export default FactoryWorkspaceSettings;
