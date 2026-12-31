/** Human-initiated, single-use capability checks. Results are evidence, never authorization to run Tasks. */
import { isProviderModelId } from "../domain/index.js";
import type { CapabilityMeasurement, CapabilityReport, CapabilityTarget, CheckableProvider, ProviderCapabilityPort } from "../ports/index.js";
import type { ProviderAccountProjection } from "./provider-account-service.js";

interface Consent {
  readonly fingerprint: string;
  readonly expires: number;
}
type Configuration = Pick<ProviderAccountProjection, "version" | "runtimes">;
const conflict = () => Object.assign(new Error("PROVIDER_CHECK_REFRESH_REQUIRED"), { statusCode: 409 });

/** Keep one check in flight across Settings windows. Reopening a panel never resumes or resends a paid turn. */
export class ProviderCapabilityCenter {
  readonly #consents = new Map<string, Consent>();
  #cache?: Promise<readonly CapabilityMeasurement[]>;
  #running: CapabilityTarget | undefined;
  #storageFailure = false;

  constructor(private readonly adapter: ProviderCapabilityPort, private readonly nextId: () => string,
    private readonly now: () => number) {}

  /** Bind the confirmation to the displayed inventory, including this runtime build and all saved model choices. */
  async inspect(settings: Configuration, runtimeKind: CheckableProvider, hash: (source: string) => string,
    confirm?: { modelId: string; confirmationId: string }) {
    const runtime = settings.runtimes.find(item => item.runtimeKind === runtimeKind);
    if (!runtime) throw conflict();
    const saved = await (this.#cache ??= this.adapter.load().catch(() => {
      this.#storageFailure = true;
      return [];
    }));
    const runtimeVersion = runtime.runtimeVersion ?? "";
    const nativeIdentity = this.adapter.nativeIdentity(runtimeKind);
    const eligible = (model: typeof runtime.models[number]) => runtime.state === "ready" &&
      nativeIdentity !== undefined && runtime.signIn?.state !== "inProgress" && runtimeVersion !== "" && model.enabled && model.available !== false &&
      (runtimeKind !== "ollama-local" || model.hosting === "local");
    const current = runtime.models.filter(model => model.id !== "" && isProviderModelId(model.id));
    const fingerprint = hash(JSON.stringify([this.adapter.releaseDigest, nativeIdentity, settings.version, runtimeKind, runtimeVersion,
      runtime.state, runtime.signIn?.state, runtime.preferences,
      current.map(model => [model.id, model.enabled, model.isDefault, model.available, model.hosting, "controls" in model ? model.controls : null])]));
    if (confirm) {
      const consent = this.#consents.get(confirm.confirmationId);
      this.#consents.delete(confirm.confirmationId);
      const model = current.find(item => item.id === confirm.modelId);
      if (this.#running || !nativeIdentity || !model || !eligible(model) || !consent || consent.expires <= this.now() ||
          consent.fingerprint !== fingerprint) throw conflict();
      this.#running = { runtimeKind, runtimeVersion, modelId: model.id };
      // Return immediately. A dropped connection must neither repeat the request nor lose the eventual verdict.
      void this.#measure(this.#running, fingerprint, nativeIdentity, saved);
    }
    const history = saved.filter(item => item.runtimeKind === runtimeKind);
    const models = [...new Set([...current.map(model => model.id), ...history.map(measurement => measurement.modelId)])].map(modelId => {
      const entry = history.find(item => item.modelId === modelId);
      const model = current.find(item => item.id === modelId);
      const testable = !!model && eligible(model);
      return { modelId, testable, ...(entry ? { measurement: {
        checkedAt: entry.checkedAt, runtimeVersion: entry.runtimeVersion, report: entry.report,
        stale: !testable || entry.fingerprint !== fingerprint || entry.runtimeVersion !== runtimeVersion,
      } } : {}) };
    });
    const confirmationId = !this.#running && models.some(item => item.testable) ? this.nextId() : undefined;
    if (confirmationId) {
      for (const [id, consent] of this.#consents) if (consent.expires <= this.now() || this.#consents.size >= 64) this.#consents.delete(id);
      this.#consents.set(confirmationId, { fingerprint, expires: this.now() + 5 * 60_000 });
    }
    return { runtimeKind, version: settings.version, runtimeVersion, models, storageFailure: this.#storageFailure,
      ...(confirmationId ? { confirmationId } : {}), ...(this.#running ? { busy: this.#running } : {}) };
  }

  /** Keep only the latest result per exact model. A failed attempt supersedes a previous success. */
  async #measure(target: CapabilityTarget, fingerprint: string, nativeIdentity: string, saved: readonly CapabilityMeasurement[]): Promise<void> {
    try {
      let report: CapabilityReport;
      try { report = await this.adapter.measure(target, nativeIdentity); }
      catch {
        report = { tools: "untested", editing: "untested", resume: "untested", vision: "untested",
          turnsRequested: 0, stoppedAt: "provider", reason: "checkFailed" };
      }
      const item = { ...target, fingerprint, checkedAt: new Date(this.now()).toISOString(), report };
      const next = [item, ...saved.filter(entry => entry.runtimeKind !== target.runtimeKind || entry.modelId !== target.modelId)].slice(0, 256);
      this.#cache = Promise.resolve(next);
      await this.adapter.save(next);
      this.#storageFailure = false;
    } catch { this.#storageFailure = true; }
    finally { this.#running = undefined; }
  }
}
