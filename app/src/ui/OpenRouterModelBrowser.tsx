/** UI-157/FR-RUNTIME-006: inspect provider-ranked pages without changing an agent's model. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ProviderAccountClientPort } from "../client/provider-accounts.js";
import type { ProviderModelBrowseQuery, ProviderModelBrowsePage, ProviderCatalogModel } from "../core/provider-model-browser.js";
import { SelectionSheet } from "./SelectionSheet.js";

const sorts: readonly (readonly [ProviderModelBrowseQuery["sort"], string])[] = [
  ["intelligence-high-to-low", "Capability · intelligence"], ["coding-high-to-low", "Capability · coding"],
  ["agentic-high-to-low", "Capability · agents"], ["pricing-low-to-high", "Price · lowest first"],
  ["pricing-high-to-low", "Price · highest first"], ["context-high-to-low", "Context · largest first"], ["most-popular", "Most popular"],
];
const capabilities = { all: "All capabilities", tools: "Tool calling", reasoning: "Reasoning", vision: "Vision", structured_outputs: "Structured output" };
/** Formats a reported token price in USD, preserving missing values as an em dash. */
const money = (value?: number) => value === undefined ? "—" : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 }).format(value);
/** Formats a reported ranking score to one decimal place without inventing a missing score. */
const score = (value?: number) => value === undefined ? "—" : value.toFixed(1);

/** Browses provider-ranked pages and optionally edits enabled-model choices through the parent callback. */
export function OpenRouterModelBrowser({ client, active, refreshKey, selection }: {
  readonly client: ProviderAccountClientPort; readonly active: boolean; readonly refreshKey: string;
  readonly selection?: { readonly enabledModelIds: readonly string[]; readonly defaultModelId: string; readonly onToggle: (id: string, checked: boolean) => void };
}) {
  const [sort, setSort] = useState<ProviderModelBrowseQuery["sort"]>("intelligence-high-to-low");
  const [capability, setCapability] = useState<ProviderModelBrowseQuery["capability"]>("all");
  const [draft, setDraft] = useState(""); const [query, setQuery] = useState("");
  const [models, setModels] = useState<readonly ProviderCatalogModel[]>([]);
  const [page, setPage] = useState<ProviderModelBrowsePage>();
  const [busy, setBusy] = useState(false); const [failed, setFailed] = useState("");
  const [selected, setSelected] = useState<ProviderCatalogModel>();
  const metricLabel = sort === "coding-high-to-low" ? "Coding" : sort === "agentic-high-to-low" ? "Agent capability" : sort === "context-high-to-low" ? "Context" : "Intelligence";
  /** Chooses the reported context size or ranking score matching the current sort. */
  const metric = (model: ProviderCatalogModel) => sort === "context-high-to-low" ? model.contextWindowTokens?.toLocaleString("en-US") ?? "—"
    : score(sort === "coding-high-to-low" ? model.codingIndex : sort === "agentic-high-to-low" ? model.agenticIndex : model.intelligenceIndex);
  const request = useRef({ id: 0, controller: undefined as AbortController | undefined });
  /** Cancels the previous page request, ignores stale responses, and deduplicates appended models by exact ID. */
  const load = useCallback(async (offset: number, append: boolean) => {
    request.current.controller?.abort();
    const controller = new AbortController(); const id = ++request.current.id;
    request.current.controller = controller;
    setBusy(true); setFailed("");
    if (!append) { setModels([]); setPage(undefined); }
    try {
      if (client.browseModels === undefined) throw new Error("MODEL_DISCOVERY_UNAVAILABLE");
      const next = await client.browseModels({ sort, capability, query, offset }, controller.signal);
      if (request.current.id !== id) return;
      setModels((current) => append ? [...new Map([...current, ...next.models].map((model) => [model.id, model])).values()] : next.models);
      setPage(next);
    } catch (error) {
      if (request.current.id === id && !controller.signal.aborted) {
        const status = error instanceof Error ? /^OPENROUTER_MODEL_DISCOVERY_HTTP_(\d{3})$/u.exec(error.message)?.[1] : undefined;
        setFailed(status === undefined ? "Could not load OpenRouter models." : `OpenRouter returned HTTP ${status} while loading models.`);
      }
    } finally { if (request.current.id === id) setBusy(false); }
  }, [client, sort, capability, query]);
  useEffect(() => {
    if (active) void load(0, false);
    return () => { request.current.controller?.abort(); request.current.id += 1; };
  }, [active, refreshKey, load]);

  return <section className="factory-openrouter-browser" aria-label="OpenRouter models" data-selectable={selection !== undefined}>
    <p>{selection === undefined ? "Compare models, then select one in an agent's model picker." : "Check models to make them available for agents, then save. Selections are kept across searches and pages."}</p>
    <div className="factory-openrouter-browser__controls">
      <form role="search" onSubmit={(event) => { event.preventDefault(); setQuery(draft.trim()); }}>
        <label>Search models<input type="search" value={draft} maxLength={128} placeholder="Name or model ID" onChange={(event) => setDraft(event.target.value)} /></label>
        <button type="submit">Search</button>
      </form>
      <label>Sort by<select value={sort} onChange={(event) => setSort(event.target.value as ProviderModelBrowseQuery["sort"])}>
        {sorts.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <label>Capability<select value={capability} onChange={(event) => setCapability(event.target.value as ProviderModelBrowseQuery["capability"])}>
        {Object.entries(capabilities).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
    </div>
    <div className="factory-openrouter-browser__status" role="status" aria-live="polite">
      {busy ? "Loading OpenRouter models…" : page === undefined ? "" : `${models.length} of ${page.totalCount} models`}
    </div>
    {failed !== "" && <div role="alert">{failed} <button type="button" onClick={() => void load(page?.nextOffset ?? 0, models.length > 0)}>Retry</button></div>}
    {page !== undefined && models.length === 0 && !busy && <p>No models match. Try a different search or capability.</p>}
    {models.length > 0 && <>
      <div className="factory-openrouter-browser__columns" aria-hidden="true"><span>Model</span><span>Input / 1M</span><span>Output / 1M</span><span>{metricLabel}</span></div>
      <ul className="factory-openrouter-browser__models">
        {models.map((model) => <li key={model.id} data-selected={selection?.enabledModelIds.includes(model.id)}>
          {selection !== undefined && <input type="checkbox" aria-label={`Enable ${model.label}`} checked={selection.enabledModelIds.includes(model.id)} disabled={selection.defaultModelId === model.id}
            onChange={(event) => selection.onToggle(model.id, event.target.checked)} />}
          <button type="button" className="factory-openrouter-browser__row" aria-label={`Details for ${model.label}`} onClick={() => setSelected(model)}>
          <span className="factory-openrouter-browser__identity"><strong>{model.label}</strong><small>{model.id}</small>
            {model.capabilities !== undefined && <small>{model.capabilities.map((value) => capabilities[value]).join(" · ")}</small>}</span>
          <span><small className="factory-openrouter-browser__mobile-label">Input / 1M</small>{money(model.inputUsdPerMillion)}</span>
          <span><small className="factory-openrouter-browser__mobile-label">Output / 1M</small>{money(model.outputUsdPerMillion)}</span>
          <span><small className="factory-openrouter-browser__mobile-label">{metricLabel}</small>{metric(model)}</span>
        </button></li>)}
      </ul>
    </>}
    {page?.nextOffset !== undefined && <button type="button" className="factory-openrouter-browser__more" disabled={busy} onClick={() => void load(page.nextOffset!, true)} aria-label="Load 20 more models">{busy ? "Loading…" : "More…"}</button>}
    <p className="factory-openrouter-browser__note">Capability rankings use Artificial Analysis indices supplied by OpenRouter. Prices are USD per million tokens; other charges may apply. Missing values appear as —.</p>
    {selected !== undefined && <SelectionSheet title={selected.label} description={selected.id} onClose={() => setSelected(undefined)}>
      {selected.description !== undefined && <p>{selected.description}</p>}
      <dl className="factory-model-metrics-grid factory-openrouter-browser__metrics">
        <div><dt>Input / 1M tokens</dt><dd>{money(selected.inputUsdPerMillion)}</dd></div>
        <div><dt>Output / 1M tokens</dt><dd>{money(selected.outputUsdPerMillion)}</dd></div>
        <div><dt>Intelligence index</dt><dd>{score(selected.intelligenceIndex)}</dd></div>
        <div><dt>Coding index</dt><dd>{score(selected.codingIndex)}</dd></div>
        <div><dt>Agent capability index</dt><dd>{score(selected.agenticIndex)}</dd></div>
        <div><dt>Context window</dt><dd>{selected.contextWindowTokens?.toLocaleString("en-US") ?? "—"}</dd></div>
        <div><dt>Capabilities</dt><dd>{selected.capabilities?.map((value) => capabilities[value]).join(", ") || "Not reported"}</dd></div>
      </dl>
      <p>Choose this exact model in the agent's model picker to use it.</p>
    </SelectionSheet>}
  </section>;
}
