/**
 * ADR-496: a Claude Code or Codex card's plan usage meters, and Claude Code's separate Anthropic API account. The service
 * projects both; this view renders the windows the agent's own account last reported and the account's one action.
 */
import type { ProviderAccountClientPort } from "../client/provider-accounts.js";
import { planUsageWindowLabel, type PlanUsage, type ProviderAccountProjection, type ProviderRuntime } from "../core/provider-account.js";
import { AgentSignInControls } from "./AgentSignInControls.js";

/** The time a window starts again, on this computer's clock. */
function resetText(resetsAt: string): string {
  const reset = new Date(resetsAt);
  const sameDay = reset.toDateString() === new Date().toDateString();
  return sameDay
    ? reset.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : reset.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
}

/** Each window as a meter with its share used and when it resets; a stopped window says so. */
export function PlanUsageMeters({ name, usage }: { readonly name: string; readonly usage: PlanUsage }) {
  return (
    <section className="factory-settings__plan-usage" aria-label={`${name} plan usage`}>
      <h5>Plan usage</h5>
      <ul>
        {usage.windows.map((window) => {
          const label = planUsageWindowLabel(window);
          return (
            <li key={`${window.kind}:${window.minutes ?? 0}`} data-state={window.state ?? "allowed"}>
              <span className="factory-settings__plan-usage-label">{label}</span>
              {window.usedPercent !== undefined && (
                <meter min={0} max={100} low={75} high={90} optimum={0} value={window.usedPercent}
                  aria-label={`${label}: ${window.usedPercent}% used`}>{window.usedPercent}%</meter>
              )}
              <span className="factory-settings__plan-usage-value">
                {window.state === "limited" ? "Limit reached" : window.usedPercent === undefined ? "Near its limit" : `${window.usedPercent}% used`}
                {window.resetsAt !== undefined && <> · resets <time dateTime={window.resetsAt}>{resetText(window.resetsAt)}</time></>}
              </span>
            </li>
          );
        })}
      </ul>
      {usage.extraUsageInUse === true && (
        <p className="factory-settings__provider-status" role="status">
          Extra usage is in use: further work is billed beyond your plan until a window resets.
        </p>
      )}
      <p className="factory-settings__plan-usage-note">
        As {name} last reported, <time dateTime={usage.observedAt}>{resetText(usage.observedAt)}</time>. Orchestra only shows
        these numbers.
      </p>
    </section>
  );
}

export interface AgentApiAccountProps {
  readonly runtime: ProviderRuntime;
  readonly client: ProviderAccountClientPort;
  readonly busy: boolean;
  readonly onBusy: (busy: boolean) => void;
  readonly onChange: (projection: ProviderAccountProjection) => void;
}

/** Claude Code's separate Console sign-in for profiles billed to the Anthropic API. */
export function AgentApiAccount({ runtime, client, busy, onBusy, onChange }: AgentApiAccountProps) {
  const account = runtime.apiAccount;
  if (account === undefined) return null;
  return (
    <section className="factory-settings__api-account" aria-label="Anthropic API account">
      <h5>Anthropic API account</h5>
      <p>
        {account.state === "signedIn"
          ? "Signed in. Profiles set to Anthropic API billing use this account; your usual Claude Code sign-in stays as it is."
          : account.state === "signedOut"
            ? "Not signed in. Profiles set to Anthropic API billing need it. Sign in with an Anthropic Console account; usage is billed to that account."
            : "Not checked yet. Refresh to check it, or sign in with an Anthropic Console account."}
      </p>
      <AgentSignInControls runtime={runtime} client={client} busy={busy} onBusy={onBusy} onChange={onChange} account="anthropicApi" />
    </section>
  );
}
