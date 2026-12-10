/** ADR-415: adding an OpenAI-compatible API account shows its steps: the key saved, the connection tested, the account added. */
import { CUSTOM_ENDPOINT_LOCATION_LABELS, type CustomEndpointLocation } from "../core/provider-account.js";
import { modelCount } from "./SettingsLocalAgents.js";

/**
 * Where an account being added stands. `key` and `replacing`: the native prompt is open; `test`: the service is listing the
 * API's models with the key; `saved`: a replaced key waits for Try again; `added`: done; `failed`: `failedStep` failed.
 */
export interface ApiAccountProgress {
  readonly name: string;
  readonly host: string;
  readonly phase: "key" | "replacing" | "test" | "saved" | "added" | "failed";
  readonly failedStep?: "key" | "test";
  readonly failure?: string;
  readonly result?: { readonly models: number; readonly omittedModels?: number; readonly location?: CustomEndpointLocation };
}

type StepState = "waiting" | "active" | "done" | "failed";
interface Step { readonly id: "key" | "test" | "add"; readonly title: string; readonly state: StepState; readonly detail?: string }

const STATE_WORDS: Readonly<Record<StepState, string>> = { waiting: "not started", active: "in progress", done: "done", failed: "failed" };

/** The three steps and where each stands. */
function accountSteps({ phase, failedStep, failure, host, result }: ApiAccountProgress): readonly Step[] {
  const failedAt = phase === "failed" ? failedStep : undefined;
  const key: Step = phase === "key" ? { id: "key", title: "Save your key", state: "active", detail: "Enter it in the secure prompt. It never passes through this window." }
    : phase === "replacing" ? { id: "key", title: "Save your key", state: "active", detail: "Enter the new key in the secure prompt." }
    : failedAt === "key" ? { id: "key", title: "Save your key", state: "failed", detail: failure ?? "The key was not saved." }
    : { id: "key", title: "Save your key", state: "done", detail: phase === "saved" ? "New key saved securely." : "Saved securely." };
  const found = result === undefined ? undefined : [`Key accepted · ${modelCount(result.models)}${result.omittedModels === undefined ? ""
    : ` (${result.omittedModels.toLocaleString()} more not shown)`}`, result.location === undefined ? undefined
    : CUSTOM_ENDPOINT_LOCATION_LABELS[result.location]].filter(part => part !== undefined).join(" · ");
  const test: Step = phase === "test" ? { id: "test", title: `Test ${host}`, state: "active", detail: "Reaching the API, checking the key and listing its models…" }
    : failedAt === "test" ? { id: "test", title: `Test ${host}`, state: "failed", detail: failure ?? "The test did not pass." }
    : phase === "added" ? { id: "test", title: `Test ${host}`, state: "done", detail: found ?? "Key accepted." }
    : { id: "test", title: `Test ${host}`, state: "waiting", detail: phase === "saved" ? "Select Try again to test the saved key."
      : "Orchestra reaches the API with your key and lists its models." };
  const add: Step = phase === "added"
    ? { id: "add", title: "Add to your agents", state: "done", detail: "Ready. Choose one of its models for an agent with Change runtime in Team setup." }
    : { id: "add", title: "Add to your agents", state: "waiting" };
  return [key, test, add];
}

/** What a screen reader hears as the steps move. */
function announcement({ phase, failedStep, host, name, result }: ApiAccountProgress): string {
  switch (phase) {
    case "key": return "Waiting for your key in the secure prompt.";
    case "replacing": return "Waiting for the new key in the secure prompt.";
    case "test": return `Testing ${host}.`;
    case "saved": return "New key saved. Select Try again to test it.";
    case "added": return `${name} added${result === undefined ? "" : `: key accepted, ${modelCount(result.models)}`}.`;
    case "failed": return failedStep === "key" ? "Saving the key did not finish." : `Testing ${host} failed.`;
  }
}

/** ADR-415 / NFR-UX-001: each step says whether it is waiting, running, done or failed; a failure is the form's one alert. */
export function ApiAccountSteps({ progress }: { readonly progress: ApiAccountProgress }) {
  return <section className="factory-settings__api-steps" aria-label={`Adding ${progress.name}`} data-phase={progress.phase}>
    <ol>
      {accountSteps(progress).map(step => <li key={step.id} data-step={step.id} data-state={step.state}
        aria-current={step.state === "active" ? "step" : undefined}>
        <span className="factory-settings__api-step-mark" aria-hidden="true" />
        <span className="factory-settings__api-step-text">
          <strong>{step.title}<span className="sr-only">, {STATE_WORDS[step.state]}</span></strong>
          {step.state === "failed" ? <p role="alert">{step.detail}</p> : step.detail !== undefined && <small>{step.detail}</small>}
        </span>
      </li>)}
    </ol>
    <p className="sr-only" role="status">{announcement(progress)}</p>
  </section>;
}
