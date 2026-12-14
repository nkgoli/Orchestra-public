/** Filter and select supplied model choices in a keyboard-accessible sheet; connection remains a separate explicit action. */

import { useId, useMemo, useState } from "react";
import type { AutonomousCodingAgentReadiness } from "../core/coding-agent-readiness.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { runtimeCannotRun, runtimeDiscoveryState, runtimeReadinessStatus } from "./runtime-readiness-labels.js";
import { SelectionSheet } from "./SelectionSheet.js";
import { CUSTOM_ENDPOINT_LOCATION_LABELS, type CustomEndpointLocation, type ProviderModelBenchmark, type ProviderModelMetrics } from "../core/provider-account.js";
import { ModelBenchmarkBadge, ModelBenchmarkNote } from "./ModelBenchmarkBadge.js";
import { ModelMetricsButton, ModelMetricSummary } from "./ModelMetrics.js";

export interface UnifiedModelChoice {
  readonly key: string;
  readonly observation: AutonomousCodingAgentReadiness;
  readonly configuredModel?: string;
  readonly providerProfileId?: string;
  readonly label: string;
  readonly disabled: boolean;
  readonly benchmark?: ProviderModelBenchmark;
  readonly metrics?: ProviderModelMetrics;
  readonly hosting?: "local" | "cloud";
  /** ADR-415: where a user-added endpoint's model runs, as the service projects it. */
  readonly place?: CustomEndpointLocation;
}
export interface UnifiedModelGroup {
  /** Stable runtime/route identity; display labels need not be unique. */
  readonly key: string;
  readonly label: string;
  readonly choices: readonly UnifiedModelChoice[];
}

/** FR-RUNTIME-006: filters only the supplied choices; never enables or substitutes models. */
export function ProviderModelPicker({ groups, selectedChoice, onSelect }: {
  readonly groups: readonly UnifiedModelGroup[];
  readonly selectedChoice: UnifiedModelChoice;
  readonly onSelect: (choice: UnifiedModelChoice) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState<string>();
  const [focusedKey, setFocusedKey] = useState(selectedChoice.key);
  const sheetId = useId();
  const selectionId = useId();
  const selectedGroup = groups.find(({ choices }) => choices.some(({ key }) => key === selectedChoice.key)) ?? groups[0]!;
  const visible = useMemo(() => groups.flatMap((group) => {
    if (provider !== undefined && provider !== group.key) return [];
    const needle = query.trim().toLocaleLowerCase();
    const choices = group.choices.filter((choice) => `${group.label} ${choice.label} ${choice.configuredModel ?? ""}`.toLocaleLowerCase().includes(needle));
    return choices.length === 0 ? [] : [{ ...group, choices }];
  }), [groups, provider, query]);
  const visibleChoices = visible.flatMap(({ choices }) => choices).filter(({ disabled }) => !disabled);
  const { observation } = selectedChoice;
  const tabChoice = visibleChoices.find(({ key }) => key === focusedKey) ?? visibleChoices[0];

  /** Dismiss the sheet and reset search/provider filters while retaining the selected model. */
  const close = () => { setOpen(false); setQuery(""); setProvider(undefined); };
  return <div className="factory-model-picker">
    <div className="factory-model-picker__overview">
      <strong>AI model</strong>
      <span className={`factory-runtime-card__availability${runtimeCannotRun(observation) ? "" : " factory-runtime-card__availability--available"}`}>
        {runtimeReadinessStatus(observation)}
      </span>
      {hasReferenceData(selectedChoice) && (
        <ModelMetricsButton showLabel label={modelLabel(selectedChoice, selectedGroup.label)}
          {...(selectedChoice.metrics === undefined ? {} : { metrics: selectedChoice.metrics })}
          {...(selectedChoice.benchmark === undefined ? {} : { benchmark: selectedChoice.benchmark })}
          providerSelected={selectedChoice.configuredModel === undefined || selectedChoice.configuredModel === "auto"} />
      )}
    </div>
    <button type="button" className="factory-model-picker__trigger" aria-label="AI model" aria-describedby={selectionId}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? sheetId : undefined} onClick={() => setOpen(true)}>
      <span className="factory-model-picker__monogram" aria-hidden="true"><FactoryIcon name="code" /></span>
      <span className="factory-model-picker__selection" id={selectionId}>
        <strong>{modelLabel(selectedChoice, selectedGroup.label)}</strong>
        <small>{selectedGroup.label}{whereItRuns(selectedChoice) === undefined ? "" : ` · ${whereItRuns(selectedChoice)}`}
          {observation.runtimeKind !== "ollama-local" && observation.version && ` · v${observation.version}`}
        </small>
      </span>
      <span className="factory-model-picker__change">Change <FactoryIcon name="arrowRight" /></span>
    </button>
    {open && <SelectionSheet id={sheetId} className="factory-model-browser" title="Choose a model" onClose={close}>
      <label className="factory-selection-search"><FactoryIcon name="search" />
        <input type="search" aria-label="Search AI models" placeholder="Search models or providers" value={query} onChange={(event) => setQuery(event.target.value)} />
      </label>
      <div className="factory-provider-chips" role="group" aria-label="Filter providers">
        <button type="button" aria-pressed={provider === undefined} onClick={() => setProvider(undefined)}>All providers</button>
        {groups.map((group) => <button key={group.key} type="button" aria-pressed={provider === group.key} onClick={() => setProvider(group.key)}>{group.label}</button>)}
      </div>
      <div className="factory-model-picker__list" role="listbox" aria-label="Provider and model options" onKeyDown={(event) => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="option"]:not(:disabled)')];
        if (options.length === 0) return;
        event.preventDefault();
        const current = options.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1
          : (current + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
        options[next]?.focus();
      }}>
        {visible.map((group) => <div className="factory-model-picker__group" key={group.key} role="group" aria-label={group.label}>
          <h3>{group.label}</h3>
          <div className="factory-model-picker__cards">{group.choices.map((choice) => <button type="button" role="option" key={choice.key}
            aria-selected={choice.key === selectedChoice.key} disabled={choice.disabled} title={choice.label}
            tabIndex={choice.key === tabChoice?.key ? 0 : -1} onFocus={() => setFocusedKey(choice.key)}
            data-sheet-autofocus={choice.key === selectedChoice.key && !choice.disabled ? "" : undefined}
            onClick={() => { onSelect(choice); close(); }}>
            <span><strong>{modelLabel(choice, group.label)}</strong>
              {choiceStatus(choice)}
              {whereItRuns(choice) !== undefined && <small className="factory-model-hosting" data-place={choice.place}>{whereItRuns(choice)}</small>}
              {choice.observation.runtimeKind === "openrouter-api" && <small>{choice.configuredModel}</small>}
              {hasReferenceData(choice) && choice.benchmark !== undefined && <ModelBenchmarkBadge benchmark={choice.benchmark}
                providerSelected={choice.configuredModel === undefined || choice.configuredModel === "auto"} />}
              {hasReferenceData(choice) && choice.metrics !== undefined && <ModelMetricSummary metrics={choice.metrics} />}</span>
            <span className="factory-selection-check" aria-hidden="true">{choice.key === selectedChoice.key ? "✓" : ""}</span>
          </button>)}</div>
        </div>)}
        {visible.length === 0 && <p className="factory-model-picker__empty" role="status">No models match that search. Try another provider or clear your search.</p>}
      </div>
      <p className="factory-selection-hint">Choose a model here, then select Connect to apply your changes.</p>
      {visibleChoices.some(hasReferenceData) && <details className="factory-settings__provider-optional"><summary>About model benchmarks</summary><ModelBenchmarkNote /></details>}
    </SelectionSheet>}
  </div>;
}

/** Show public reference scores only for eligible choices with actual data. */
function hasReferenceData(choice: UnifiedModelChoice): boolean {
  const { runtimeKind } = choice.observation;
  return !choice.disabled && runtimeKind !== "ollama-local" && runtimeKind !== "openrouter-api" &&
    runtimeKind !== "custom-api" && (choice.metrics !== undefined || choice.benchmark !== undefined);
}

/** Describe discovery separately from a settled, disabled model choice. */
function choiceStatus(choice: UnifiedModelChoice) {
  const discovery = runtimeDiscoveryState(choice.observation);
  if (discovery === "notChecked") return <small>Not checked yet</small>;
  if (discovery === "checking") return <small>Checking installed runtime</small>;
  return choice.disabled ? <small>Unavailable for this runtime</small> : null;
}

/** Where a choice runs: a user-added endpoint's projected place (ADR-415), or Ollama's Cloud or Local hosting. */
function whereItRuns(choice: UnifiedModelChoice): string | undefined {
  if (choice.place !== undefined) return CUSTOM_ENDPOINT_LOCATION_LABELS[choice.place];
  return choice.hosting === undefined ? undefined : choice.hosting === "cloud" ? "Cloud" : "Local";
}

/** Remove a repeated provider prefix from the displayed choice label without changing its model identity. */
function modelLabel(choice: UnifiedModelChoice, groupLabel: string): string {
  const prefix = `${groupLabel} — `;
  return choice.label.startsWith(prefix) ? choice.label.slice(prefix.length) : choice.label;
}
