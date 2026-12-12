/** FR-COST-003. Shared local spending controls are independent of per-execution Task allowances. */
import { useId, useState } from "react";
import type { ProjectBudgetView } from "@orchestra/schemas/wire/task-usage";
import type { ScopeDescriptor } from "../core/scope.js";
import type { ProjectBudgetClientPort } from "../core/task-usage-port.js";
import { useSettingsRead } from "./useSettingsRead.js";

const dollars = (microUsd: number) => (microUsd / 1_000_000).toLocaleString(undefined,
  { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6 });

/** Blank disables a limit. Avoid silently rounding a small typed dollar amount or accepting exponent notation. */
function amount(text: string, usd: boolean): number | null {
  const value = text.trim();
  if (!value) return null;
  if (!(usd ? /^\d+(?:\.\d{1,2})?$/u : /^\d+$/u).test(value)) return NaN;
  const [whole, fraction = ""] = value.split(".");
  const parsed = usd ? Number(whole) * 100 + Number(fraction.padEnd(2, "0")) : Number(whole);
  return parsed > 0 && Number.isSafeInteger(parsed * (usd ? 10_000 : 1)) ? parsed : NaN;
}

export function SettingsProjectBudget({ client, scope }: { readonly client: ProjectBudgetClientPort; readonly scope: ScopeDescriptor }) {
  const id = useId();
  const [view, setView] = useState<ProjectBudgetView>();
  const [tokens, setTokens] = useState("");
  const [cost, setCost] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const accept = (next: ProjectBudgetView) => {
    setView(next);
    setTokens(next.tokenLimit === null ? "" : String(next.tokenLimit));
    setCost(next.costLimitCents === null ? "" : (next.costLimitCents / 100).toFixed(2));
    setConfirm(false);
  };
  const failed = useSettingsRead(client, (source, signal) => source.loadProjectBudget(scope.projectId, signal), accept,
    "The project budget could not be loaded.", scope.projectId);
  if (!view) return failed ?? <p role="status">Loading project budget…</p>;
  const tokenLimit = amount(tokens, false);
  const costLimitCents = amount(cost, true);
  const changed = tokenLimit !== view.tokenLimit || costLimitCents !== view.costLimitCents;
  const valid = !Number.isNaN(tokenLimit) && !Number.isNaN(costLimitCents);

  async function apply(action: "save" | "refresh" | "reset") {
    if (!view || busy || !valid || (action === "reset" && (!confirm || changed))) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (action === "refresh") accept(await client.loadProjectBudget(scope.projectId));
      else {
        accept(await client.saveProjectBudget(scope.projectId, view.version, tokenLimit, costLimitCents, action === "reset"));
        setNotice(action === "reset" ? "New budget period started. Usage history is unchanged." : "Project budget saved.");
      }
    } catch {
      if (action === "refresh") setError("Could not refresh usage. Try again.");
      else {
        setError("Could not save the project budget. Check the latest limits before trying again.");
        await client.loadProjectBudget(scope.projectId).then(accept).catch(() => undefined);
      }
    } finally {
      setBusy(false);
    }
  }

  return <section className="factory-settings__providers" aria-label="Project budget">
    <header className="factory-settings__provider-header"><div>
      <h3>Shared budget · {scope.projectName}</h3>
      <p>Includes the Manager, Tasks, helpers and retries. Leave either field blank to turn that limit off.</p>
    </div></header>
    <form className="factory-settings__provider-form settings-card" onSubmit={event => {
      event.preventDefault();
      if (changed && valid) void apply("save");
    }}>
      {view.reached && <p role="alert">Project budget reached. Raise the limit or reset the period, then retry paused work.</p>}
      {view.startedAt && <p className="settings-row__help">Usage since {new Date(view.startedAt).toLocaleString()}</p>}
      <div className="settings-row">
        <div className="settings-row__text">
          <label className="settings-row__label" htmlFor={id + "-tokens"}>Weighted tokens</label>
          <p className="settings-row__help" id={id + "-token-count"}>{view.tokens.toLocaleString()} used{view.tokenLimit !== null &&
            ` of ${view.tokenLimit.toLocaleString()}`}. Cache reads count at 10%.</p>
          {Number.isNaN(tokenLimit) && <p role="alert">Enter a positive whole number of tokens.</p>}
        </div>
        <input className="settings-number" id={id + "-tokens"} aria-describedby={id + "-token-count"} inputMode="numeric"
          placeholder="Off" value={tokens} disabled={busy || confirm} aria-invalid={Number.isNaN(tokenLimit)}
          onChange={event => { setTokens(event.target.value); setNotice(""); }} />
      </div>
      <div className="settings-row">
        <div className="settings-row__text">
          <label className="settings-row__label" htmlFor={id + "-usd"}>Cost in USD</label>
          <p className="settings-row__help" id={id + "-cost-count"}>{dollars(view.microUsd)} recorded{view.costLimitCents !== null &&
            ` of ${dollars(view.costLimitCents * 10_000)}`}</p>
          {Number.isNaN(costLimitCents) && <p role="alert">Enter a positive amount with up to two decimal places.</p>}
        </div>
        <input className="settings-number" id={id + "-usd"} aria-describedby={id + "-cost-count"} inputMode="decimal"
          placeholder="Off" value={cost} disabled={busy || confirm} aria-invalid={Number.isNaN(costLimitCents)}
          onChange={event => { setCost(event.target.value); setNotice(""); }} />
      </div>
      {!!view.unpriced && <p role="status">{view.unpriced.toLocaleString()} usage {view.unpriced === 1 ? "report has" : "reports have"} no price. Set a token limit to cover these.</p>}
      <p className="settings-row__help">New turns stop when recorded usage reaches either limit. Running turns can finish and exceed it. Missing usage does not count. This cannot cap your provider bill.</p>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      {confirm ? <div>
        <p>Restart both counters for {scope.projectName}? Limits and historical usage will be kept.</p>
        <div className="settings-card__actions">
          <button type="button" disabled={busy} onClick={() => setConfirm(false)}>Cancel</button>
          <button type="button" disabled={busy} onClick={() => void apply("reset")}>Start new period</button>
        </div>
      </div> : <div className="settings-card__actions">
        <button type="button" disabled={busy || changed} onClick={() => void apply("refresh")}>Refresh usage</button>
        {view.startedAt && <button type="button" disabled={busy || changed} onClick={() => setConfirm(true)}>Reset period…</button>}
        <button className="factory-settings__provider-primary" type="submit" disabled={busy || !changed || !valid}>Save project budget</button>
      </div>}
    </form>
  </section>;
}
