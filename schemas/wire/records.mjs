// Shared record validation for both cockpit snapshots and focused client reads.

/** The server owns roster order, the portrait cap, and the overflow count. */
export function parseProjectTeamPreview(value) {
    const candidate = object(value);
    const agents = array(candidate["agents"], 3).map((entry) => {
        const item = object(entry);
        const color = text(item["color"], 7);
        if (!/^#[0-9a-f]{6}$/iu.test(color))
            throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
        return { id: identifier(item["id"]), name: text(item["name"], 128), role: text(item["role"], 128), color };
    });
    const remainingAgentCount = candidate["remainingAgentCount"];
    if (!Number.isSafeInteger(remainingAgentCount) || remainingAgentCount < 0 ||
        remainingAgentCount > 30 || new Set(agents.map(({ id }) => id)).size !== agents.length ||
        (remainingAgentCount > 0 && agents.length !== 3)) {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    return { agents, remainingAgentCount: remainingAgentCount };
}

/** Select the Manager/Consultant roster and reject retired team configuration. */
export function parseWorkspaceTeam(value) {
    const candidate = object(value);
    if (Object.keys(candidate).some((key) => !["manager", "consultants"].includes(key)))
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    const manager = candidate["manager"] === undefined
        ? undefined
        : agent(candidate["manager"]);
    const result = {
        ...(manager === undefined ? {} : { manager }),
        consultants: array(candidate["consultants"], 32).map(agent),
    };
    const members = manager === undefined ? result.consultants : [manager, ...result.consultants];
    if (new Set(members.map(({ id }) => id)).size !== members.length)
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    return result;
}

/** Select a displayable agent record and validate model options against the declared runtime without probing that runtime. */
function agent(value) {
    const candidate = object(value);
    const runtimeKind = candidate["runtimeKind"];
    const configuredModel = candidate["configuredModel"];
    const configuredReasoningEffort = candidate["configuredReasoningEffort"];
    const configuredSpeed = candidate["configuredSpeed"];
    const experimentalContextManagement = candidate["experimentalContextManagement"];
    const executionBackendId = candidate["executionBackendId"];
    if ((experimentalContextManagement !== undefined &&
        typeof experimentalContextManagement !== "boolean") ||
        (experimentalContextManagement === true &&
            (runtimeKind !== "codex-cli" || configuredModel !== "gpt-6-astra" ||
                (executionBackendId !== undefined && executionBackendId !== "acp-runtime")))) {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    const providerProfileId = candidate["providerProfileId"];
    if (runtimeKind !== undefined &&
        runtimeKind !== "codex-cli" &&
        runtimeKind !== "claude-code-cli" &&
        runtimeKind !== "github-copilot-cli" &&
        runtimeKind !== "gemini-cli" &&
        runtimeKind !== "qwen-code-cli" &&
        runtimeKind !== "muse-code-cli" &&
        runtimeKind !== "grok-build-cli" &&
        runtimeKind !== "openrouter-api" && runtimeKind !== "custom-api" &&
        runtimeKind !== "nvidia-kimi-api" &&
        runtimeKind !== "ollama-local") {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    const color = text(candidate["color"], 7);
    if (!/^#[0-9a-f]{6}$/iu.test(color)) {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    if (configuredModel !== undefined &&
        (typeof configuredModel !== "string" ||
            !/^[A-Za-z0-9~][A-Za-z0-9._:/~\[\]-]{0,127}$/u.test(configuredModel))) {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    if (configuredModel !== undefined && runtimeKind === undefined) {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    if (configuredReasoningEffort !== undefined &&
        (typeof configuredReasoningEffort !== "string" ||
            ![
                "off",
                "minimal",
                "low",
                "medium",
                "high",
                "xhigh",
                "adaptive",
                "max",
                "ultra",
            ].includes(configuredReasoningEffort))) {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    if (configuredSpeed !== undefined &&
        configuredSpeed !== "standard" &&
        configuredSpeed !== "fast") {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    if ((configuredReasoningEffort !== undefined || configuredSpeed !== undefined) &&
        runtimeKind === undefined) {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    if (executionBackendId !== undefined &&
        (typeof executionBackendId !== "string" ||
            !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(executionBackendId))) {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    if (providerProfileId !== undefined &&
        (typeof providerProfileId !== "string" ||
            !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(providerProfileId))) {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    if (providerProfileId !== undefined && runtimeKind === undefined) {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    const delegateOnly = candidate["delegateOnly"];
    if (delegateOnly !== undefined && typeof delegateOnly !== "boolean") {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    const conserveTokens = candidate["conserveTokens"];
    if (conserveTokens !== undefined && typeof conserveTokens !== "boolean") {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    const agentMerges = candidate["agentMerges"];
    if (agentMerges !== undefined && typeof agentMerges !== "boolean") {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    const subagentRole = candidate["subagentRole"];
    if (subagentRole !== undefined && subagentRole !== "explorer" && subagentRole !== "worker") {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    const roleInstructions = candidate["roleInstructions"] === undefined ? undefined : text(candidate["roleInstructions"], 2000);
    // ADR-496: a Claude Code profile's billing; the service checks its shape, so the client keeps a plain copy of a known kind.
    const billing = candidate["billing"] === undefined ? undefined : agentBilling(candidate["billing"]);
    // ADR-499: a subagent profile's role: Designer or Code reviewer.
    const teamRole = candidate["teamRole"];
    if (teamRole !== undefined && teamRole !== "designer" && teamRole !== "reviewer") {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    return {
        id: identifier(candidate["id"]),
        name: text(candidate["name"], 128),
        role: text(candidate["role"], 128),
        color,
        ...(runtimeKind === undefined ? {} : { runtimeKind }),
        ...(configuredModel === undefined ? {} : { configuredModel }),
        ...(configuredReasoningEffort === undefined
            ? {}
            : {
                configuredReasoningEffort: configuredReasoningEffort,
            }),
        ...(configuredSpeed === undefined
            ? {}
            : { configuredSpeed: configuredSpeed }),
        ...(executionBackendId === undefined ? {} : { executionBackendId }),
        ...(experimentalContextManagement === undefined ? {} : { experimentalContextManagement }),
        ...(providerProfileId === undefined ? {} : { providerProfileId }),
        ...(delegateOnly === undefined ? {} : { delegateOnly }),
        ...(conserveTokens === undefined ? {} : { conserveTokens }),
        ...(agentMerges === undefined ? {} : { agentMerges }),
        ...(subagentRole === undefined ? {} : { subagentRole }),
        ...(roleInstructions === undefined ? {} : { roleInstructions }),
        ...(billing === undefined ? {} : { billing }),
        ...(teamRole === undefined ? {} : { teamRole }),
    };
}

/** ADR-496: read one billing choice: a known kind and its bounded settings, or refuse the response. */
function agentBilling(value) {
    const billing = object(value);
    const kind = billing["kind"];
    if (kind === "subscription" || kind === "anthropicApi") return { kind };
    if (kind === "bedrock") {
        return { kind, region: text(billing["region"], 32),
            ...(billing["awsProfile"] === undefined ? {} : { awsProfile: text(billing["awsProfile"], 64) }) };
    }
    if (kind === "vertex") return { kind, region: text(billing["region"], 32), projectId: text(billing["projectId"], 64) };
    throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
}

/** Require a record-shaped registry value before reading its fields. */
function object(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    return value;
}

/** Bound a registry collection without validating or copying its entries. */
function array(value, max) {
    if (!Array.isArray(value) || value.length > max) {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    return value;
}

/** Reject blank, oversized, or NUL-containing registry text while preserving accepted whitespace. */
function text(value, max) {
    if (typeof value !== "string" ||
        value.trim().length === 0 ||
        value.length > max ||
        value.includes("\0")) {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    return value;
}

/** Require a bounded registry identifier with no path separators. */
function identifier(value) {
    if (typeof value !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) {
        throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    return value;
}

/** Validate the additive cockpit metadata, never infer a candidate from prose. */
export function validateGitChangeReferences(value) {
    if (!Array.isArray(value) || value.length > 512)
        invalidGitReference();
    const keys = ["sourceMessageId", "candidateId", "workItemId", "agentId", "attemptId", "baseCommit", "commitSha", "branch", "status", "sealedAt", "statusRecordedAt", "integrationRef", "blockedReason", "mergeReasonCode", "publicationCandidateId", "requestId", "undo", "taskUndo", "revertedBy", "laterMerges", "checks"];
    const seen = new Set();
    for (const entry of value) {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry) || Object.keys(entry).some((key) => !keys.includes(key)))
            invalidGitReference();
        for (const key of ["sourceMessageId", "candidateId", "workItemId", "agentId", "attemptId"]) {
            if (typeof entry[key] !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/u.test(entry[key]))
                invalidGitReference();
        }
        for (const key of ["baseCommit", "commitSha"]) {
            if (typeof entry[key] !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(entry[key]))
                invalidGitReference();
        }
        if (entry.baseCommit.length !== entry.commitSha.length)
            invalidGitReference();
        for (const key of ["branch", "integrationRef"]) {
            if (key === "integrationRef" && entry[key] === undefined)
                continue;
            if (typeof entry[key] !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,511}$/u.test(entry[key]) || entry[key].includes(".."))
                invalidGitReference();
        }
        for (const key of ["sealedAt", "statusRecordedAt"]) {
            if (typeof entry[key] !== "string" || entry[key].length > 64 || !Number.isFinite(Date.parse(entry[key])))
                invalidGitReference();
        }
        if (!["candidateSubmitted", "integrated", "blocked"].includes(entry.status))
            invalidGitReference();
        if (entry.blockedReason !== undefined && entry.blockedReason !== "targetConflict")
            invalidGitReference();
        if (entry.mergeReasonCode !== undefined && (typeof entry.mergeReasonCode !== "string" || !/^[A-Z][A-Z0-9_]{0,127}$/u.test(entry.mergeReasonCode)))
            invalidGitReference();
        // ADR-300: a blocked card names either the publication conflict or the automatic merge's reason, never both.
        if ((entry.status === "blocked") !== ((entry.blockedReason === "targetConflict") !== (entry.mergeReasonCode !== undefined)))
            invalidGitReference();
        if (entry.status !== "blocked" && (entry.blockedReason !== undefined || entry.mergeReasonCode !== undefined))
            invalidGitReference();
        if (entry.requestId !== undefined && (typeof entry.requestId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(entry.requestId)))
            invalidGitReference();
        if (entry.undo !== undefined)
            validateGitChangeUndo(entry.undo, entry.requestId);
        // ADR-497: a Task's undo or go-back, the undo commit that reversed this result, and the later merges a go-back would reverse.
        if (entry.taskUndo !== undefined)
            validateGitChangeUndo(entry.taskUndo, entry.workItemId, ["keepCandidateId"]);
        if (entry.revertedBy !== undefined && (typeof entry.revertedBy !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(entry.revertedBy)))
            invalidGitReference();
        if (entry.laterMerges !== undefined && (!Number.isSafeInteger(entry.laterMerges) || entry.laterMerges < 1 || entry.laterMerges > 512 ||
            entry.status !== "integrated" || entry.revertedBy !== undefined))
            invalidGitReference();
        if (entry.checks !== undefined)
            validateGitChangeChecks(entry.checks);
        if (entry.publicationCandidateId !== undefined && (typeof entry.publicationCandidateId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/u.test(entry.publicationCandidateId)))
            invalidGitReference();
        const identity = JSON.stringify([entry.sourceMessageId, entry.candidateId]);
        if (seen.has(identity))
            invalidGitReference();
        seen.add(identity);
    }
}

/** ADR-344: a result's checks: an overall status, whether a failure holds the merge, and up to eight named checks, without command text or output. */
function validateGitChangeChecks(checks) {
    if (checks === null || typeof checks !== "object" || Array.isArray(checks) ||
        Object.keys(checks).some((key) => !["status", "recordedAt", "held", "results"].includes(key)) ||
        !["running", "waiting", "passed", "failed"].includes(checks.status) ||
        (checks.held !== undefined && (checks.held !== true || checks.status !== "failed")) ||
        typeof checks.recordedAt !== "string" || checks.recordedAt.length > 64 || !Number.isFinite(Date.parse(checks.recordedAt)) ||
        !Array.isArray(checks.results) || checks.results.length > 8)
        invalidGitReference();
    for (const result of checks.results) {
        if (result === null || typeof result !== "object" || Array.isArray(result) ||
            Object.keys(result).some((key) => !["name", "status", "exitCode"].includes(key)) ||
            typeof result.name !== "string" || result.name.length < 1 || result.name.length > 60 ||
            !["pending", "passed", "failed", "timedOut", "skipped", "error"].includes(result.status) ||
            (result.exitCode !== undefined && !Number.isSafeInteger(result.exitCode)))
            invalidGitReference();
    }
}

/** ADR-343: a card's request undo; it names the request it belongs to and the commit that reversed it. ADR-497: a Task's undo may name the result it kept. */
function validateGitChangeUndo(undo, ownerId, extra = []) {
    if (ownerId === undefined || undo === null || typeof undo !== "object" || Array.isArray(undo) ||
        Object.keys(undo).some((key) => !["status", "recordedAt", "commitSha", "reasonCode", ...extra].includes(key)))
        invalidGitReference();
    if (undo.keepCandidateId !== undefined && (typeof undo.keepCandidateId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(undo.keepCandidateId)))
        invalidGitReference();
    if (typeof undo.recordedAt !== "string" || undo.recordedAt.length > 64 || !Number.isFinite(Date.parse(undo.recordedAt)))
        invalidGitReference();
    const commit = undo.commitSha !== undefined && typeof undo.commitSha === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(undo.commitSha);
    const reason = undo.reasonCode !== undefined && typeof undo.reasonCode === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(undo.reasonCode);
    if (undo.status === "undone" ? !commit || undo.reasonCode !== undefined
        : undo.status === "blocked" ? !reason || undo.commitSha !== undefined
            : undo.status !== "undoing" || undo.commitSha !== undefined || undo.reasonCode !== undefined)
        invalidGitReference();
}

/** Validate Task/submission coordinates and a SHA-256 revision token without resolving the stored output. */
export function validateSubmittedOutputReference(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value))
        invalidOutputReference();
    const result = value;
    if (![result.workItemId, result.submissionId].every((coordinate) => typeof coordinate === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,511}$/u.test(coordinate)) ||
        typeof result.outputRevision !== "string" || !/^[a-f0-9]{64}$/u.test(result.outputRevision))
        invalidOutputReference();
}

/** Reject malformed Git card metadata with the shared cockpit response error. */
function invalidGitReference() { throw new Error("COCKPIT_PROJECTION_INVALID"); }
/** Reject malformed submitted-output coordinates with the focused output error. */
function invalidOutputReference() { throw new Error("PROJECT_OUTPUT_REFERENCE_INVALID"); }
