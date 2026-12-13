/** Public testkit exports group deterministic fakes and conformance helpers; importing this module does not start runtimes. */

export {
  FakeCancellationError,
  ScriptExhaustedError,
  ScriptedFault,
} from "./errors.mjs";
export { FakeClock } from "./fake-clock.mjs";
export {
  FakeRemoteChatClock,
  FakeRemoteChatIds,
  FakeRemoteChatSecrets,
  FakeRemoteChatFetch,
  FakeRemoteChatGateway,
  FakeRemoteChatLocalService,
  FakeRemoteChatAccessBridge,
  FakeRemoteChatAccessBridges,
  FakeRemoteChatKeys,
} from "./fake-remote-chat.mjs";
export { FakeCommandProcesses, fakeDeadlineClock } from "./fake-command-process.mjs";
export {
  FakeAgentBackend,
  FakeAgentBackendError,
} from "./fake-agent-backend.mjs";
export { FakeAgentPublicActivityObserver } from "./fake-agent-public-activity.mjs";
export {
  FakeAgentTaskEvidenceCollector,
  agentTaskManifest,
  resultForManifest,
} from "./fake-agent-task-evidence.mjs";
export { assertAgentBackendConformance } from "./agent-backend-conformance.mjs";
export { FakeEventStore } from "./fake-event-store.mjs";
export { FakeManagerHierarchyCommandJournal } from "./fake-manager-hierarchy-command-journal.mjs";
export { FakeProjectRegistryFactory } from "./fake-project-registry.mjs";
export { FakeProjectGitWorkspace } from "./fake-project-git-workspace.mjs";
export { FakeRequestUndoGit } from "./fake-request-undo.mjs";
export { FakeProjectCheckRunner, FakeProjectCheckCandidates } from "./fake-project-checks.mjs";
export { FakeAgentToolPolicy } from "./fake-agent-tool-policy.mjs";
export {
  FakeProviderAccountFactory,
  FakeProviderAuthDriverRegistry,
  fakeProviderAuthDrivers,
} from "./fake-provider-account.mjs";
export { FakeProviderAdapterLauncher } from "./fake-provider-adapter.mjs";
export { FakeProvider } from "./fake-provider.mjs";
export { FakeRunner } from "./fake-runner.mjs";
export { FakeCodingAgentTaskContexts } from "./fake-coding-agent-runtime.mjs";
export {
  FakeCheckEvidenceFactory,
} from "./fake-work-item.mjs";
export {
  FakeArtifactBlobStore,
  FakeArtifactKeyProvider,
} from "./fake-artifacts.mjs";
export {
  artifactVersion,
  byteChunks,
  sha256 as artifactSha256,
} from "./artifact-fixtures.mjs";
export {
  FakeSidecarUpgrade,
  FakeUpgradeJournal,
} from "./fake-sidecar-upgrade.mjs";
export {
  FakeLifecycleConfirmation,
  FakeStagedUpgradeCatalog,
} from "./fake-lifecycle-helper.mjs";
export {
  FakeContextReceiptStore,
  FakeContextSigner,
} from "./fake-context-receipt.mjs";
export {
  FakeStaffingActivation,
  FakeStaffingGrants,
} from "./fake-staffing.mjs";
export { FakeConsultationFactory } from "./fake-consultation.mjs";
export {
  FakeRequirementAcceptanceGuard,
  FakeRequirementHasher,
  FakeRequirementSetBindingStore,
  FakeRequirementSetFactory,
} from "./fake-requirement-set.mjs";
export {
  FakeProjectLeadContextReceipts,
  FakeProjectLeadEligibility,
  FakeProjectLeadStore,
} from "./fake-project-lead.mjs";
export { FakeOperationalDiagnostics } from "./fake-operational-diagnostics.mjs";
export { FakeGitProcess } from "./fake-git-process.mjs";
export { FakeDeliveryPreviewSupervisor } from "./fake-delivery-preview.mjs";
export { FakeNodeWebPreviewRuntime } from "./fake-node-web-preview-runtime.mjs";
export { FakeAcpRuntimeHostClient } from "./fake-acp-runtime-host.mjs";
export { FakeRemoteWorkerRegistry } from "./fake-remote-worker-registry.mjs";
export { FakeRemotePairingCredentialStore } from "./fake-remote-pairing-credentials.mjs";
export { FakeRemoteProjectContextCryptography } from "./fake-remote-project-context.mjs";
export { FakeRemoteWorkerResultWorkspace } from "./fake-remote-result-package.mjs";
export {
  FakeRemoteAgentBackendAuthority,
  FakeRemoteAgentBackendSessionStore,
  FakeRemoteAgentBackendTransport,
} from "./fake-remote-runtime-continuity.mjs";
export {
  FakeTaskWorkingSetCheckpointStore,
  FakeTaskWorkingSetContentInspector,
  FakeTaskWorkingSetIntegrityProvider,
} from "./fake-task-working-set.mjs";
export { FakeApprovalFactory } from "./fake-approval.mjs";
export { FakeProjectPlanFactory } from "./fake-project-plan.mjs";
export { FakeProjectDiagramFactory } from "./fake-project-diagram.mjs";
export { FakeProjectDesignFactory } from "./fake-project-design.mjs";
export { FakeResearchRunFactory } from "./fake-research-run.mjs";
export { FakeProjectEvidenceStore } from "./fake-project-evidence-store.mjs";
export { FakeDesignScreenRenderer, FakeDesignViewGrants, FakeProjectDesignImageSource, FakeProjectDesignImageStore, fakeDesignScreenPng, fakePointableElements }
  from "./fake-design-render.mjs";
export { FakeProjectCorpusCapability } from "./fake-project-corpus.mjs";
export { FakeManagerContextBridge } from "./fake-manager-context-bridge.mjs";
export { FakeCodingAgentTaskContext } from "./fake-coding-agent-task-context.mjs";
export { FakeProjectWorkspaceSelections } from "./fake-project-workspace-selections.mjs";
export { FakeProjectGitHubGateway } from "./fake-project-github.mjs";
export { FakeProjectGitHubPublicationGateway } from "./fake-project-github-publication.mjs";
export { FakeAgentProcessOwnership } from "./fake-agent-process-ownership.mjs";
export { FakeTaskRuntimeRecoveryStore } from "./fake-task-runtime-recovery-store.mjs";
export { FakeProjectOutputCustody } from "./fake-project-output-custody.mjs";
export { FakeArtifactReviewFactory } from "./fake-artifact-review.mjs";
export { FAKE_GENERATED_PNG, FakeOpenRouterImages, FakeProviderModelBrowser } from "./fake-openrouter-images.mjs";
export { FakeProjectReadContextBridge } from "./fake-project-read-context-bridge.mjs";
export { FakeCustomModelDiscovery } from "./fake-custom-model-discovery.mjs";
export { FakeAgentSignIn } from "./fake-agent-sign-in.mjs";

export { FakeMcpConnections } from "./fake-mcp-connections.mjs";

export { FakeManagedMcp } from "./fake-managed-mcp.mjs";
export { FakeBundledMcpInventory } from "./fake-bundled-mcp-inventory.mjs";
export { FakeUsageTelemetryStore } from "./fake-usage-telemetry-store.mjs";
export { FakeAdjustableLimits, FakeLimitSettings } from "./fake-adjustable-limits.mjs";
export { FakeGeneratedChatImageStore } from "./fake-generated-chat-image-store.mjs";
export { FakeProjectArchiveFiles } from "./fake-project-archive-files.mjs";
export { FakeContextSigningTrust } from "./fake-context-signing-trust.mjs";
export { FakeProjectArchiveSelections } from "./fake-project-archive-selections.mjs";
