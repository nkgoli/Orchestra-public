/** Present discovered managed runtimes and explicit model/account choices, preserving unavailable current assignments for visibility. */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import type { AutonomousCodingAgentReadiness } from "../core/coding-agent-readiness.js";
import type { ProviderAccountProjection } from "../core/provider-account.js";
import { isVisibleProviderRuntime } from "../core/provider-account.js";
import { ProviderModelPicker, type UnifiedModelChoice, type UnifiedModelGroup } from "./ProviderModelPicker.js";
import { ChoiceChips } from "./SelectionSheet.js";
import { runtimeCannotRun, runtimeDisplayName, runtimeReadinessReason, runtimeReadinessStatus } from "./runtime-readiness-labels.js";
import type {
  CodingAgentRuntimeKind,
  WorkspaceAgentBilling,
  WorkspaceAgentReasoningEffort,
  WorkspaceAgentSpeed,
} from "../core/project-registry.js";
import type {
  RuntimeLaunchPreferences,
  WorkspaceAgent,
} from "./FactoryWorkspaceShared.js";

interface RuntimeModelOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
}

/** Known stored effort values; availability comes only from the selected model's announcement. */
const EFFORT_LABELS: Readonly<Record<WorkspaceAgentReasoningEffort, string>> = {
  off: "Off", none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High",
  xhigh: "Extra High", adaptive: "Adaptive", max: "Max", ultra: "Ultra",
};

/** Gate the model picker on account loading and supported managed backend observations. */
export function FactoryManagedRuntimeCards({
  agent,
  connectSlot = null,
  observations,
  providerAccounts,
  providerAccountStatus = "notConfigured",
  onConnect,
}: {
  readonly connectSlot?: HTMLDivElement | null;
  readonly agent: WorkspaceAgent;
  readonly observations: readonly AutonomousCodingAgentReadiness[];
  readonly providerAccounts?: ProviderAccountProjection | undefined;
  readonly providerAccountStatus?: "notConfigured" | "loading" | "ready" | "unavailable";
  readonly onConnect: (
    agent: WorkspaceAgent,
    observation: AutonomousCodingAgentReadiness,
    preferences: RuntimeLaunchPreferences,
  ) => void;
}) {
  if (providerAccounts === undefined && (providerAccountStatus === "loading" || providerAccountStatus === "unavailable")) {
    return <p role="status">{providerAccountStatus === "loading"
      ? "Loading saved models…" : "Saved models could not be loaded. Open Settings → Agents to refresh."}</p>;
  }
  const managed = observations.filter(
    (observation) =>
      (observation.connectionMode === "managedGateway" ||
        observation.connectionMode === "managedRuntime") &&
      observation.executionBackendId !== undefined &&
      isVisibleProviderRuntime(observation.runtimeKind),
  );
  return managed.length === 0
    ? null
    : (
        <ManagedRuntimePicker
          agent={agent}
          connectSlot={connectSlot}
          observations={managed}
          providerAccounts={providerAccounts}
          providerAccountStatus={providerAccountStatus}
          onConnect={onConnect}
        />
      );
}

/** Maintain the human’s model/preferences draft across refreshed discovery and submit only an explicit Connect action. */
function ManagedRuntimePicker({
  agent,
  connectSlot,
  observations,
  providerAccounts,
  providerAccountStatus,
  onConnect,
}: {
  readonly connectSlot: HTMLDivElement | null;
  readonly agent: WorkspaceAgent;
  readonly observations: readonly AutonomousCodingAgentReadiness[];
  readonly providerAccounts?: ProviderAccountProjection | undefined;
  readonly providerAccountStatus: "notConfigured" | "loading" | "ready" | "unavailable";
  readonly onConnect: (
    agent: WorkspaceAgent,
    observation: AutonomousCodingAgentReadiness,
    preferences: RuntimeLaunchPreferences,
  ) => void;
}) {
  const modelGroups = useMemo(
    () => unifiedModelGroups(observations, agent, providerAccounts),
    [agent.configuredModel, agent.executionBackendId, agent.runtimeKind, observations, providerAccounts],
  );
  const modelChoices = useMemo(
    () => modelGroups.flatMap(({ choices }) => choices),
    [modelGroups],
  );
  const preferredChoice = preferredUnifiedChoice(modelChoices, agent);
  const selectionTouched = useRef(false);
  const manualChoice = useRef<UnifiedModelChoice | undefined>(undefined);
  const [selectionKey, setSelectionKey] = useState(preferredChoice.key);

  useEffect(() => {
    selectionTouched.current = false;
    manualChoice.current = undefined;
    setSelectionKey(preferredChoice.key);
  }, [agent.id]);

  useEffect(() => {
    if (!selectionTouched.current && (agent.runtimeKind === undefined || !modelChoices.some(({ key }) => key === selectionKey))) {
      setSelectionKey(preferredChoice.key);
    }
  }, [agent.runtimeKind, modelChoices, preferredChoice.key, selectionKey]);
  const selectedChoice = modelChoices.find(({ key }) => key === selectionKey) ??
    (manualChoice.current === undefined ? preferredChoice : { ...manualChoice.current, disabled: true });
  const observation = selectedChoice.observation;
  const alreadySelected =
    agent.runtimeKind === observation.runtimeKind &&
    (agent.executionBackendId ?? "acp-runtime") ===
      observation.executionBackendId;
  const [configuredReasoningEffort, setConfiguredReasoningEffort] = useState<
    "" | WorkspaceAgentReasoningEffort
  >(alreadySelected ? (agent.configuredReasoningEffort ?? "") : "");
  const [configuredSpeed, setConfiguredSpeed] = useState<WorkspaceAgentSpeed>(
    alreadySelected ? (agent.configuredSpeed ?? "standard") : "standard",
  );
  const [experimentalContextManagement, setExperimentalContextManagement] = useState(
    alreadySelected && agent.experimentalContextManagement === true,
  );
  // ADR-496: which account a Claude Code profile bills, with the cloud's region and names where one needs them.
  const savedBilling = agent.runtimeKind === "claude-code-cli" ? agent.billing : undefined;
  const [billingKind, setBillingKind] = useState<WorkspaceAgentBilling["kind"]>(savedBilling?.kind ?? "subscription");
  const [billingRegion, setBillingRegion] = useState(
    savedBilling?.kind === "bedrock" || savedBilling?.kind === "vertex" ? savedBilling.region : "");
  const [awsProfile, setAwsProfile] = useState(savedBilling?.kind === "bedrock" ? savedBilling.awsProfile ?? "" : "");
  const [vertexProject, setVertexProject] = useState(savedBilling?.kind === "vertex" ? savedBilling.projectId : "");
  useEffect(() => {
    setBillingKind(savedBilling?.kind ?? "subscription");
    setBillingRegion(savedBilling?.kind === "bedrock" || savedBilling?.kind === "vertex" ? savedBilling.region : "");
    setAwsProfile(savedBilling?.kind === "bedrock" ? savedBilling.awsProfile ?? "" : "");
    setVertexProject(savedBilling?.kind === "vertex" ? savedBilling.projectId : "");
  }, [agent.id, savedBilling?.kind, savedBilling?.kind === "bedrock" || savedBilling?.kind === "vertex" ? savedBilling.region : undefined,
    savedBilling?.kind === "bedrock" ? savedBilling.awsProfile : undefined, savedBilling?.kind === "vertex" ? savedBilling.projectId : undefined]);

  useEffect(() => {
    const sameModel = agent.runtimeKind === observation.runtimeKind &&
      agent.configuredModel === selectedChoice.configuredModel;
    setConfiguredReasoningEffort(
      sameModel
        ? (agent.configuredReasoningEffort ?? "")
        : "",
    );
    setConfiguredSpeed(
      sameModel
        ? (agent.configuredSpeed ?? "standard")
        : "standard",
    );
    setExperimentalContextManagement(
      sameModel &&
        agent.experimentalContextManagement === true,
    );
  }, [
    agent.configuredModel,
    agent.configuredReasoningEffort,
    agent.configuredSpeed,
    agent.experimentalContextManagement,
    agent.id,
    agent.runtimeKind,
    observation.runtimeKind,
    selectedChoice.configuredModel,
  ]);
  const configuredModel = selectedChoice.configuredModel;
  const modelControls = providerAccounts?.runtimes?.find(({ runtimeKind }) => runtimeKind === observation.runtimeKind)
    ?.models.find(({ id }) => id === configuredModel)?.controls ??
    observation.models?.find(({ id }) => id === configuredModel)?.controls;
  const supportsEffort = modelControls?.reasoningEfforts !== undefined || [
    "codex-cli",
    "claude-code-cli",
    "github-copilot-cli",
    "nvidia-kimi-api",
  ].includes(observation.runtimeKind);
  const supportsSpeed = modelControls?.speeds !== undefined ||
    observation.runtimeKind === "codex-cli" ||
    observation.runtimeKind === "claude-code-cli";
  const effortOptions: readonly (readonly ["" | WorkspaceAgentReasoningEffort, string])[] = [
    ["", "Provider default"],
    ...(modelControls?.reasoningEfforts ?? []).flatMap((value) => Object.hasOwn(EFFORT_LABELS, value)
      ? [[value as WorkspaceAgentReasoningEffort, EFFORT_LABELS[value as WorkspaceAgentReasoningEffort]] as const] : []),
    ...(configuredReasoningEffort !== "" && !modelControls?.reasoningEfforts?.includes(configuredReasoningEffort)
      ? [[configuredReasoningEffort, `${EFFORT_LABELS[configuredReasoningEffort]} (saved; not announced)`] as const] : []),
  ];
  const unrecognizedEfforts = modelControls?.reasoningEfforts?.filter(value => !Object.hasOwn(EFFORT_LABELS, value)) ?? [];
  const speedOptions: readonly (readonly [WorkspaceAgentSpeed, string])[] = [
    ["standard", "Provider default"],
    ...(modelControls?.speeds?.includes("fast") ? [["fast", "Fast"] as const] : []),
    ...(configuredSpeed === "fast" && !modelControls?.speeds?.includes("fast")
      ? [["fast", "Fast (saved; not announced)"] as const] : []),
  ];
  const unannouncedPreference = (supportsEffort && configuredReasoningEffort !== "" &&
    modelControls?.reasoningEfforts !== undefined && !modelControls.reasoningEfforts.includes(configuredReasoningEffort)) ||
    (supportsSpeed && configuredSpeed === "fast" && modelControls?.speeds !== undefined && !modelControls.speeds.includes("fast"));
  const supportsContextManagement =
    observation.runtimeKind === "codex-cli" &&
    observation.executionBackendId === "acp-runtime" &&
    configuredModel === "gpt-6-astra";
  const providerDriver = providerAccounts?.drivers.find(
    (driver) => driver.runtimeKind === observation.runtimeKind,
  );
  const requiresProviderProfile = providerDriver?.loginQualified === true;

  const readyProviderProfiles = (providerAccounts?.profiles ?? []).filter(
    (profile) =>
      profile.runtimeKind === observation.runtimeKind && profile.state === "ready",
  );
  const preferredProviderProfileId = readyProviderProfiles.some(
    ({ id }) => id === agent.providerProfileId,
  ) ? agent.providerProfileId! : "";
  const [providerProfileId, setProviderProfileId] = useState(
    preferredProviderProfileId,
  );
  const boundProviderProfileId = selectedChoice.providerProfileId ?? providerProfileId;

  useEffect(() => {
    setProviderProfileId(preferredProviderProfileId);
  }, [agent.id, observation.runtimeKind, preferredProviderProfileId]);
  const providerAccountsPending =
    !isLocalModelRuntime(observation.runtimeKind) &&
    (providerAccountStatus === "loading" || providerAccountStatus === "unavailable");
  const supportsBilling = observation.runtimeKind === "claude-code-cli";
  const billing = supportsBilling ? billingChoice(billingKind, billingRegion, awsProfile, vertexProject) : undefined;
  const apiAccountState = providerAccounts?.runtimes?.find(({ runtimeKind }) => runtimeKind === "claude-code-cli")?.apiAccount?.state;
  const billingBlocked = supportsBilling && (billing === undefined || (billingKind === "anthropicApi" && apiAccountState === "signedOut"));

  const modelDetail = observation.models?.find(({ id }) => id === configuredModel)?.statusDetail;
  const showReason = runtimeCannotRun(observation) || Boolean(observation.statusDetail) ||
    observation.reason !== "authenticated" || observation.runtimeKind === "ollama-local" ||
    observation.runtimeKind === "github-copilot-cli";
  // Keep validation with the draft while the action stays visible outside the scrolling settings.
  const connectButton = (
    <button
      type="button"
      className="factory-runtime-use-model is-primary"
      disabled={
        selectedChoice.disabled ||
        unannouncedPreference ||
        observation.state !== "available" ||
        providerAccountsPending ||
        billingBlocked ||
        (requiresProviderProfile && boundProviderProfileId === "")
      }
      onClick={() => {
        onConnect(agent, observation, {
          ...(configuredModel === undefined || configuredModel === ""
            ? {}
            : { configuredModel }),
          ...(supportsEffort && configuredReasoningEffort !== ""
            ? { configuredReasoningEffort }
            : {}),
          ...(supportsSpeed ? { configuredSpeed } : {}),
          ...(observation.runtimeKind === "codex-cli"
            ? { experimentalContextManagement: supportsContextManagement && experimentalContextManagement }
            : {}),
          ...(requiresProviderProfile ? { providerProfileId: boundProviderProfileId } : {}),
          ...(billing === undefined ? {} : { billing }),
        });
      }}
    >
      Connect {agent.name}
    </button>
  );

  return (
    <article className="factory-runtime-card factory-runtime-picker" data-provider={observation.runtimeKind}>
      <div className="factory-runtime-actions">
        <ProviderModelPicker
          groups={modelGroups}
          selectedChoice={selectedChoice}
          onSelect={(choice) => {
            selectionTouched.current = true;
            manualChoice.current = choice;
            setSelectionKey(choice.key);
          }}
        />
        {(showReason || modelDetail) && (
          <div className="factory-runtime-card__details">
            {showReason && <p>{runtimeReadinessReason(observation)}</p>}
            {modelDetail && <p>{modelDetail}</p>}
            {observation.runtimeKind === "ollama-local" && <details><summary>Connection details</summary><p>OpenCode via ACP</p>
              {observation.version !== undefined && <span>Version {observation.version}</span>}
            </details>}
          </div>
        )}
        {supportsEffort && (
          <ChoiceChips label="Effort" accessibleLabel="Agent effort" value={configuredReasoningEffort}
            hint={modelControls?.defaultReasoningEffort === undefined ? undefined
              : `Default · ${EFFORT_LABELS[modelControls.defaultReasoningEffort as WorkspaceAgentReasoningEffort] ?? modelControls.defaultReasoningEffort}`}
            options={effortOptions} disabled={observation.state !== "available"}
            onChange={setConfiguredReasoningEffort} />
        )}
        {unrecognizedEfforts.length > 0 && (
          <small>This version cannot set these reported effort options: {unrecognizedEfforts.join(", ")}. Use provider default.</small>
        )}
        {supportsSpeed && (
          <ChoiceChips label="Speed" accessibleLabel="Agent speed" value={configuredSpeed}
            options={speedOptions} disabled={observation.state !== "available"} onChange={setConfiguredSpeed} />
        )}
        {(supportsEffort || supportsSpeed) && modelControls === undefined && (
          <small role="status">This model has not announced effort or speed options. Use its provider default or refresh models in Settings → Agents.</small>
        )}
        {unannouncedPreference && (
          <small role="status">A saved option was not announced by this model. Choose an announced option or its provider default to connect.</small>
        )}
        {observation.runtimeKind === "codex-cli" && (
          <div className="factory-runtime-context-preference" hidden={!supportsContextManagement}>
            <ChoiceChips label="Context management" accessibleLabel="Experimental context management"
              value={supportsContextManagement && experimentalContextManagement ? "experimental" : "off"}
              options={[["off", "Off (default)"], ["experimental", "Experimental"]]}
              disabled={!supportsContextManagement || observation.state !== "available"}
              onChange={(value) => setExperimentalContextManagement(value === "experimental")} />
            <small>
              Codex checks eligibility when a new local Astra session starts. Requires ChatGPT Plus, Pro or Pro Lite sign-in.
              API keys are unsupported. Project memory stays unchanged.
            </small>
          </div>
        )}
        {supportsBilling && (
          <div className="factory-runtime-billing">
            <ChoiceChips label="Billing" accessibleLabel="Claude Code billing" value={billingKind}
              options={BILLING_OPTIONS} disabled={observation.state !== "available"} onChange={setBillingKind} />
            {billingKind === "subscription" && (
              <small>Uses the account Claude Code is signed in to, usually your Claude plan. Settings → Agents shows its usage windows.</small>
            )}
            {billingKind === "anthropicApi" && (
              <small role={apiAccountState === "signedOut" ? "alert" : undefined}>
                {apiAccountState === "signedIn"
                  ? "Billed to the Anthropic Console account Claude Code signed in to for API billing."
                  : apiAccountState === "signedOut"
                    ? "Sign in for API billing in Settings → Agents → Claude Code first."
                    : "Uses Claude Code's separate Anthropic API sign-in. Check it in Settings → Agents → Claude Code."}
                {" "}It keeps its own Claude Code folder, so your usual Claude Code settings don't apply to it.
              </small>
            )}
            {(billingKind === "bedrock" || billingKind === "vertex") && (
              <div className="factory-runtime-billing__fields">
                <label>
                  <span>{billingKind === "bedrock" ? "AWS region" : "Google Cloud region"}</span>
                  <input value={billingRegion} onChange={(event) => setBillingRegion(event.target.value.trim())}
                    placeholder={billingKind === "bedrock" ? "us-east-1" : "us-east5"} spellCheck={false} autoComplete="off"
                    aria-invalid={billingRegion !== "" && !BILLING_REGION.test(billingRegion)} />
                </label>
                {billingKind === "bedrock" ? (
                  <label>
                    <span>AWS profile (optional)</span>
                    <input value={awsProfile} onChange={(event) => setAwsProfile(event.target.value.trim())}
                      placeholder="default" spellCheck={false} autoComplete="off"
                      aria-invalid={awsProfile !== "" && !AWS_PROFILE.test(awsProfile)} />
                  </label>
                ) : (
                  <label>
                    <span>Google Cloud project ID</span>
                    <input value={vertexProject} onChange={(event) => setVertexProject(event.target.value.trim())}
                      placeholder="my-project" spellCheck={false} autoComplete="off"
                      aria-invalid={vertexProject !== "" && !GCP_PROJECT.test(vertexProject)} />
                  </label>
                )}
                <small>
                  {billingKind === "bedrock"
                    ? "Claude Code uses your own AWS credentials on this computer. Orchestra never sees a key."
                    : "Claude Code uses your own Google Cloud sign-in (gcloud application default credentials). Orchestra never sees a key."}
                  {" "}Choose a model alias such as Opus or Sonnet; Claude Code maps it to the cloud's model.
                </small>
              </div>
            )}
          </div>
        )}
        {requiresProviderProfile && observation.runtimeKind !== "custom-api" && (
          <div className="factory-runtime-account-choice">
            <ChoiceChips label="Provider account" value={providerProfileId}
              options={[["", "Choose an account"], ...readyProviderProfiles.map((profile) =>
                [profile.id, profile.label + (profile.accountHint === undefined ? "" : ` — ${profile.accountHint}`)] as const)]}
              onChange={setProviderProfileId} />
            {readyProviderProfiles.length === 0 && <small>No verified account is ready. Use Settings → Agents.</small>}
          </div>
        )}
        {providerAccountsPending && !requiresProviderProfile && (
          <small role="status">
            {providerAccountStatus === "loading"
              ? "Checking provider accounts…"
              : "Provider accounts could not be checked."}
          </small>
        )}
        {connectSlot ? createPortal(connectButton, connectSlot) : connectButton}
      </div>
    </article>
  );
}

/** ADR-496: the accounts a Claude Code profile may bill. */
const BILLING_OPTIONS: readonly (readonly [WorkspaceAgentBilling["kind"], string])[] = [
  ["subscription", "Claude Code's sign-in"],
  ["anthropicApi", "Anthropic API"],
  ["bedrock", "Amazon Bedrock"],
  ["vertex", "Google Vertex AI"],
];
/** The same shapes the service accepts; it checks them again. */
const BILLING_REGION = /^[a-z][a-z0-9-]{1,31}$/u;
const AWS_PROFILE = /^[A-Za-z0-9][A-Za-z0-9._+=,@-]{0,63}$/u;
const GCP_PROJECT = /^[a-z][a-z0-9.:-]{4,62}[a-z0-9]$/u;

/** The billing record for the chosen account, or undefined while a cloud's required names are missing or malformed. */
function billingChoice(kind: WorkspaceAgentBilling["kind"], region: string, awsProfile: string, project: string): WorkspaceAgentBilling | undefined {
  if (kind === "subscription" || kind === "anthropicApi") return { kind };
  if (!BILLING_REGION.test(region)) return undefined;
  if (kind === "bedrock") {
    if (awsProfile !== "" && !AWS_PROFILE.test(awsProfile)) return undefined;
    return { kind, region, ...(awsProfile === "" ? {} : { awsProfile }) };
  }
  return GCP_PROJECT.test(project) ? { kind, region, projectId: project } : undefined;
}

/** Combine runtime discovery and saved model preferences, retaining current assignments and disabled empty/unavailable choices. */
function unifiedModelGroups(
  observations: readonly AutonomousCodingAgentReadiness[],
  agent: WorkspaceAgent,
  providerAccounts: ProviderAccountProjection | undefined,
): readonly UnifiedModelGroup[] {
  return observations.flatMap((observation): readonly UnifiedModelGroup[] => {
    const key = unifiedChoiceKey(observation, "provider");
    const runtimeLabel = runtimeDisplayName(observation.displayName);
    if (
      observation.state !== "available" &&
      !isLocalModelRuntime(observation.runtimeKind)
    ) {
      return [{
        key,
        label: runtimeLabel,
        choices: [{
          key: unifiedChoiceKey(observation, "unavailable"),
          observation,
          label: `${runtimeLabel} \u2014 ${agent.runtimeKind === observation.runtimeKind && agent.configuredModel ? `${agent.configuredModel} (current assignment) \u2014 ` : ""}${runtimeReadinessStatus(observation)}`,
          ...(agent.runtimeKind === observation.runtimeKind && agent.configuredModel ? { configuredModel: agent.configuredModel } : {}),
          disabled: true,
        }],
      }];
    }

    const runtime = providerAccounts?.runtimes?.find((entry) => entry.runtimeKind === observation.runtimeKind);
    // ADR-415: each API account is a provider of its own; the servers the human runs stay under Local.
    if (observation.runtimeKind === "custom-api" && runtime !== undefined) {
      const groups = customEndpointGroups(observation, agent, runtime, providerAccounts);
      if (groups.length > 0) return groups;
    }
    const baseOptions: readonly RuntimeModelOption[] = isLocalModelRuntime(observation.runtimeKind) && runtime?.preferences === undefined
      ? localModelOptions(observation.models)
      : runtime === undefined
        ? ["openrouter-api", "custom-api"].includes(observation.runtimeKind) ? [] : [{ value: "", label: "Provider default" }]
        : runtime.models.filter(({ enabled, available }) => enabled && available !== false).map((model) => ({ value: model.id, label: `${model.label}${model.isDefault && model.id !== "" ? " (default)" : ""}` }));
    const existingModel = agent.configuredModel ?? "";
    const retainExisting =
      agent.runtimeKind === observation.runtimeKind &&
      (agent.executionBackendId ?? "acp-runtime") === observation.executionBackendId &&
      !baseOptions.some(({ value }) => value === existingModel);
    const options: readonly RuntimeModelOption[] = [
      ...baseOptions,
      ...(retainExisting ? [{ value: existingModel, label: `${existingModel || "Provider default"} (current assignment)`, disabled: isLocalModelRuntime(observation.runtimeKind) || ["openrouter-api", "custom-api"].includes(observation.runtimeKind) }] : []),
    ];
    const choices: UnifiedModelChoice[] = options.map((option) => ({
      key: unifiedChoiceKey(
        observation,
        option.value === "" ? "default" : `model:${option.value}`,
      ),
      observation,
      ...(option.value === "" ? {} : { configuredModel: option.value }),
      label: `${runtimeLabel} \u2014 ${option.label}`,
      disabled: option.disabled === true,
      ...(() => {
        const providerProfileId = runtime?.models.find(({ id }) => id === option.value)?.providerProfileId;
        return providerProfileId === undefined ? {} : { providerProfileId };
      })(),
      ...(() => {
        const hosting = observation.models?.find(({ id }) => id === option.value)?.hosting;
        return hosting === undefined ? {} : { hosting };
      })(),
      ...(() => {
        const model = runtime?.category === "local" ? undefined : runtime?.models.find(({ id }) => id === option.value);
        return { ...(model?.benchmark === undefined ? {} : { benchmark: model.benchmark }),
          ...(model?.metrics === undefined ? {} : { metrics: model.metrics }) };
      })(),
    }));
    if (choices.length === 0) {
      choices.push({
        key: unifiedChoiceKey(observation, "no-model"),
        observation,
        label: `${runtimeLabel} \u2014 ${runtime?.preferences?.enabledModelIds.length === 0 ? "No models selected · choose in Settings" : "No models discovered"}`,
        disabled: true,
      });
    }
    return [{ key, label: runtimeLabel, choices }];
  });
}

/**
 * ADR-415: the user-added endpoints as providers. Each API account is a group under its own name, its models by their own
 * names; the servers the human runs share Local. Every model says where its endpoint runs. A current assignment no longer
 * listed stays visible, disabled, under its account or Local. Empty when no endpoint lists a model.
 */
function customEndpointGroups(
  observation: AutonomousCodingAgentReadiness,
  agent: WorkspaceAgent,
  runtime: NonNullable<ProviderAccountProjection["runtimes"]>[number],
  providerAccounts: ProviderAccountProjection | undefined,
): readonly UnifiedModelGroup[] {
  const key = unifiedChoiceKey(observation, "provider");
  const usable = new Set(runtime.models.filter(({ enabled, available }) => enabled && available !== false).map(({ id }) => id));
  const endpoints = (providerAccounts?.profiles ?? []).filter((profile) => profile.runtimeKind === "custom-api" && profile.customEndpoint !== undefined);
  const choice = (profile: (typeof endpoints)[number], modelId: string, label: string): UnifiedModelChoice => ({
    key: unifiedChoiceKey(observation, `model:${modelId}`),
    observation,
    configuredModel: modelId,
    label,
    disabled: false,
    providerProfileId: profile.id,
    ...(profile.customEndpoint!.location === undefined ? {} : { place: profile.customEndpoint!.location }),
  });
  const groups: { key: string; label: string; profileId?: string; choices: UnifiedModelChoice[] }[] = endpoints
    .filter((profile) => profile.customEndpoint!.kind === "api")
    .map((profile) => ({
      key: `${key}::${encodeURIComponent(profile.id)}`,
      label: profile.label,
      profileId: profile.id,
      choices: profile.customEndpoint!.models.filter(({ id }) => usable.has(id))
        .map((model) => choice(profile, model.id, `${profile.label} — ${model.label}`)),
    }));
  const servers = {
    key,
    label: "Local",
    choices: endpoints.filter((profile) => profile.customEndpoint!.kind !== "api").flatMap((profile) =>
      profile.customEndpoint!.models.filter(({ id }) => usable.has(id)).map((model) =>
        choice(profile, model.id, `Local — ${runtime.models.find(({ id }) => id === model.id)?.label ?? model.label}`))),
  };
  const listed = [...groups, servers].some(({ choices }) => choices.some(({ configuredModel }) => configuredModel === agent.configuredModel));
  if (agent.runtimeKind === "custom-api" && agent.configuredModel !== undefined && !listed) {
    // The model's ID is internal, so an assignment its endpoint no longer lists is shown by what happened to it.
    const home = groups.find(({ profileId }) => profileId === agent.providerProfileId) ?? servers;
    home.choices.push({ key: unifiedChoiceKey(observation, `model:${agent.configuredModel}`), observation, configuredModel: agent.configuredModel,
      label: `${home.label} — No longer listed (current assignment)`, disabled: true });
  }
  for (const group of groups) {
    if (group.choices.length === 0) group.choices.push({ key: unifiedChoiceKey(observation, `no-model:${group.profileId}`), observation,
      label: `${group.label} — Not ready · test it again in Settings`, disabled: true });
  }
  return [...groups, ...(servers.choices.length > 0 ? [servers] : [])]
    .map(({ key: groupKey, label, choices }) => ({ key: groupKey, label, choices }));
}

/** Choose the initial display selection by exact assignment, then enabled runtime/model availability; this does not connect an agent. */
function preferredUnifiedChoice(
  choices: readonly UnifiedModelChoice[],
  agent: WorkspaceAgent,
): UnifiedModelChoice {
  const matchingRuntime = choices.filter(
    ({ observation }) =>
      observation.runtimeKind === agent.runtimeKind &&
      observation.executionBackendId ===
        (agent.executionBackendId ?? "acp-runtime"),
  );
  const exactModel = matchingRuntime.find(
    ({ configuredModel }) => configuredModel === agent.configuredModel,
  );
  return exactModel ??
    matchingRuntime.find(({ disabled }) => !disabled) ??
    choices.find(({ disabled }) => !disabled) ??
    choices[0]!;
}

/** Encode runtime, backend and model choice into a stable picker identity. */
function unifiedChoiceKey(
  observation: AutonomousCodingAgentReadiness,
  choice: string,
): string {
  return [
    observation.runtimeKind,
    observation.executionBackendId ?? "managed",
    choice,
  ].map(encodeURIComponent).join("::");
}

/** Sort discovered local model labels and retain every entry for display; runtime admission is checked elsewhere. */
function localModelOptions(
  models: AutonomousCodingAgentReadiness["models"],
): readonly RuntimeModelOption[] {
  return [...(models ?? [])]
    .sort((left, right) => left.label.localeCompare(right.label))
    .map((model) => ({
      value: model.id,
      label: localModelLabel(model.label, model),
      disabled: false,
    }));
}

/** Show known context capacity and qualification/quality metadata without inferring capabilities. */
function localModelLabel(
  label: string,
  model: NonNullable<AutonomousCodingAgentReadiness["models"]>[number],
): string {
  return [
    label,
    model.contextWindowTokens === undefined
      ? undefined
      : `${Math.floor(model.contextWindowTokens / 1024)}K context`,
    model.availability === "qualificationRequired"
      ? "qualification required"
      : model.quality,
  ].filter((part): part is string => part !== undefined).join(" \u2014 ");
}

/** Identify the Ollama-specific discovery presentation path; custom API models use saved provider metadata. */
function isLocalModelRuntime(
  runtimeKind: CodingAgentRuntimeKind,
): runtimeKind is "ollama-local" {
  return runtimeKind === "ollama-local";
}
