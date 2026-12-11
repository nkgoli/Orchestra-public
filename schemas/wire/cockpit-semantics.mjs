/** Handwritten cockpit constraints supplement generated JSON Schema validation without granting command authority. */

import { parseRoute } from './routes.mjs';
import { validateChatImageGallery } from './chat-image-gallery-semantics.mjs';
import { parseProjectTeamPreview, parseWorkspaceTeam, validateGitChangeReferences, validateSubmittedOutputReference } from './records.mjs';
// Cross-field, bounded-content and authority checks for the cockpit wire view.
/** Check bounded sections, route identities, and dashboard consistency, then detach the validated projection from its input. */
function validateCockpitProjection(value) {
    const projection = object(value, "COCKPIT_PROJECTION_INVALID");
    if (projection["chatImageGallery"] !== undefined) validateChatImageGallery(projection["chatImageGallery"]);
    const scope = object(projection["scope"], "COCKPIT_PROJECTION_INVALID");
    for (const field of [
        "organization",
        "environment",
        "projectName",
        "dataClassification",
    ]) {
        boundedString(scope[field], 256, "COCKPIT_PROJECTION_INVALID");
    }
    identifier(scope["projectId"]);
    identifier(scope["authorizationGeneration"]);
    const projects = boundedArray(projection["projects"], 1000);
    for (const entry of projects) {
        const item = object(entry, "COCKPIT_PROJECTION_INVALID");
        identifier(item["id"]);
        boundedString(item["name"], 256, "COCKPIT_PROJECTION_INVALID");
        nonNegativeInteger(item["attentionCount"]);
        if (item["teamPreview"] !== undefined)
            parseProjectTeamPreview(item["teamPreview"]);
    }
    positiveInteger(projection["registryVersion"], "COCKPIT_PROJECTION_INVALID");
    positiveInteger(projection["projectRevision"], "COCKPIT_PROJECTION_INVALID");
    if (projection["workspaceTeam"] !== undefined) {
        validateWorkspaceTeam(projection["workspaceTeam"]);
    }
    const channels = boundedArray(projection["channels"], 2000);
    for (const entry of channels) {
        const item = object(entry, "COCKPIT_PROJECTION_INVALID");
        identifier(item["id"]);
        boundedString(item["name"], 256, "COCKPIT_PROJECTION_INVALID");
        if (!["projectRoom", "workItem", "deliberation", "restricted"].includes(String(item["kind"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        nonNegativeInteger(item["unreadCount"]);
        nonNegativeInteger(item["needsDecisionCount"]);
    }
    identifier(projection["loadedProjectId"]);
    identifier(projection["selectedChannelId"]);
    positiveInteger(projection["selectedChannelVersion"], "COCKPIT_PROJECTION_INVALID");
    nonNegativeInteger(projection["crossProjectAttentionCount"]);
    const committed = boundedArray(projection["committed"], 10000);
    uniqueEventIds(committed);
    for (const entry of committed)
        validateCommittedEntry(entry);
    if (projection["committedHistory"] !== undefined) {
        validateChatHistoryWindow(projection["committedHistory"], "COCKPIT_PROJECTION_INVALID");
    }
    if (projection["chatrooms"] !== undefined)
        validateChatrooms(projection["chatrooms"]);
    if (projection["teamConversations"] !== undefined) {
        const conversationIds = new Set();
        for (const conversationValue of boundedArray(projection["teamConversations"], 2000)) {
            const conversation = object(conversationValue, "COCKPIT_PROJECTION_INVALID");
            const conversationId = identifier(conversation["conversationId"]);
            if (conversationIds.has(conversationId)) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
            conversationIds.add(conversationId);
            const workItemId = identifier(conversation["workItemId"]);
            const workItemRoute = boundedString(conversation["workItemRoute"], 2048, "COCKPIT_PROJECTION_INVALID");
            const threadRoute = boundedString(conversation["threadRoute"], 2048, "COCKPIT_PROJECTION_INVALID");
            validateCorrespondenceRoutes({
                conversationId,
                workItemId,
                workItemRoute,
                threadRoute,
            });
            if (conversation["workItemKey"] !== undefined) {
                identifier(conversation["workItemKey"]);
            }
            if (conversation["workItemTitle"] !== undefined) {
                boundedString(conversation["workItemTitle"], 1024, "COCKPIT_PROJECTION_INVALID");
            }
            for (const participantId of boundedArray(conversation["participantIds"], 100)) {
                identifier(participantId);
            }
            const messages = boundedArray(conversation["messages"], 10000);
            uniqueEventIds(messages);
            for (const messageValue of messages) {
                validateCommittedEntry(messageValue);
                const message = object(messageValue, "COCKPIT_PROJECTION_INVALID");
                if (message["kind"] !== "message" ||
                    message["channelId"] !== conversationId) {
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                }
            }
            if (conversation["history"] !== undefined) {
                validateChatHistoryWindow(conversation["history"], "COCKPIT_PROJECTION_INVALID");
            }
        }
    }
    const provisional = boundedArray(projection["provisional"], 500);
    for (const entry of provisional) {
        const item = object(entry, "COCKPIT_PROJECTION_INVALID");
        identifier(item["provisionalId"]);
        positiveInteger(item["scopeGeneration"], "COCKPIT_PROJECTION_INVALID");
        identifier(item["channelId"]);
        boundedString(item["summary"], 16384, "COCKPIT_PROJECTION_INVALID");
        nonNegativeInteger(item["sequence"]);
        if (!["providerDelta", "toolProgress"].includes(String(item["kind"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if (!["streaming", "interrupted"].includes(String(item["status"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if (item["observed"] !== undefined) {
            validateObservedActivity(item["observed"]);
        }
    }
    if (projection["managerCommunication"] !== undefined) {
        const communication = object(projection["managerCommunication"], "COCKPIT_PROJECTION_INVALID");
        if (!["starting", "ready", "responding", "failed"].includes(String(communication["state"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        boundedString(communication["observedAt"], 64, "COCKPIT_PROJECTION_INVALID");
        if (communication["reasonCode"] !== undefined) {
            boundedString(communication["reasonCode"], 128, "COCKPIT_PROJECTION_INVALID");
        }
        if (communication["agents"] !== undefined) {
            const agentIds = new Set();
            for (const value of boundedArray(communication["agents"], 256)) {
                const agent = object(value, "COCKPIT_PROJECTION_INVALID");
                const agentId = identifier(agent["agentId"]);
                if (agentIds.has(agentId))
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                agentIds.add(agentId);
                boundedString(agent["name"], 256, "COCKPIT_PROJECTION_INVALID");
                if (!["manager", "consultant"].includes(String(agent["role"]))) {
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                }
                if (!["starting", "ready", "failed"].includes(String(agent["state"]))) {
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                }
                boundedString(agent["observedAt"], 64, "COCKPIT_PROJECTION_INVALID");
                if (agent["reasonCode"] !== undefined) {
                    boundedString(agent["reasonCode"], 128, "COCKPIT_PROJECTION_INVALID");
                }
            }
        }
    }
    if (projection["startupRecovery"] !== undefined) {
        const recovery = object(projection["startupRecovery"], "COCKPIT_PROJECTION_INVALID");
        if (!["pending", "recovering", "ready", "failed"].includes(String(recovery["status"])) ||
            !Number.isSafeInteger(recovery["completedSteps"]) || !Number.isSafeInteger(recovery["totalSteps"]) ||
            Number(recovery["completedSteps"]) < 0 || Number(recovery["totalSteps"]) < 1 ||
            Number(recovery["completedSteps"]) > Number(recovery["totalSteps"]))
            throw new Error("COCKPIT_PROJECTION_INVALID");
        if (recovery["reasonCode"] !== undefined)
            boundedString(recovery["reasonCode"], 128, "COCKPIT_PROJECTION_INVALID");
    }
    if (projection["activeWork"] !== undefined) {
        validateActiveAgentWork(projection["activeWork"]);
    }
    if (projection["agentActivity"] !== undefined) {
        validateAgentActivity(projection["agentActivity"], String(scope["projectId"]));
    }
    if (projection["deliverySummary"] !== undefined) {
        validateDeliverySummary(projection["deliverySummary"]);
    }
    if (projection["desktopControl"] !== undefined) {
        validateDesktopControl(projection["desktopControl"]);
    }
    if (projection["taskOutputSummaries"] !== undefined) {
        for (const entry of boundedArray(projection["taskOutputSummaries"], 128)) {
            validateDeliverySummary(entry);
            validateSubmittedOutputReference(object(entry, "COCKPIT_PROJECTION_INVALID")["output"]);
        }
    }
    if (projection["taskOutputSummariesTruncated"] !== undefined && typeof projection["taskOutputSummariesTruncated"] !== "boolean") {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (projection["gitChanges"] !== undefined)
        validateGitChangeReferences(projection["gitChanges"]);
    if (projection["gitChangesTruncated"] !== undefined && typeof projection["gitChangesTruncated"] !== "boolean") {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (projection["requirementReview"] !== undefined) {
        validateRequirementReview(projection["requirementReview"]);
    }
    if (projection["planReview"] !== undefined) {
        validatePlanReview(projection["planReview"]);
    }
    if (projection["planningStudios"] !== undefined) {
        validatePlanningStudios(projection["planningStudios"]);
    }
    if (projection["workHierarchy"] !== undefined) {
        validateWorkHierarchy(projection["workHierarchy"]);
    }
    const phases = boundedArray(projection["phases"], 100);
    for (const phaseValue of phases) {
        const phase = object(phaseValue, "COCKPIT_PROJECTION_INVALID");
        identifier(phase["id"]);
        boundedString(phase["name"], 256, "COCKPIT_PROJECTION_INVALID");
        if (phase["percentComplete"] !== undefined) {
            percentage(phase["percentComplete"]);
        }
        for (const itemValue of boundedArray(phase["items"], 5000)) {
            validateWorkItem(itemValue);
        }
    }
    boundedString(projection["now"], 64, "COCKPIT_PROJECTION_INVALID");
    validateBrief(projection["brief"]);
    validateIntervention(projection["intervention"]);
    if (projection["memoryInspector"] !== undefined) {
        validateMemoryInspector(projection["memoryInspector"]);
    }
    if (projection["canvases"] !== undefined) {
        validateCanvasProjections(projection["canvases"]);
    }
    for (const verb of boundedArray(projection["availableInterventions"], 9)) {
        if (![
            "pause",
            "resume",
            "stop",
            "retry",
            "changePriority",
            "changeBudget",
            "approve",
            "reject",
            "reassign",
        ].includes(String(verb))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
    }
    const dashboard = object(projection["dashboard"], "COCKPIT_PROJECTION_INVALID");
    const cardProjectIds = new Set();
    for (const cardValue of boundedArray(dashboard["cards"], 1000)) {
        const card = object(cardValue, "COCKPIT_PROJECTION_INVALID");
        const projectId = identifier(card["projectId"]);
        if (cardProjectIds.has(projectId))
            throw new Error("COCKPIT_PROJECTION_INVALID");
        cardProjectIds.add(projectId);
        boundedString(card["projectName"], 256, "COCKPIT_PROJECTION_INVALID");
        boundedString(card["phase"], 256, "COCKPIT_PROJECTION_INVALID");
        nonNegativeInteger(card["activeRunCount"]);
        nonNegativeInteger(card["openWorkItemCount"]);
        nonNegativeInteger(card["attentionCount"]);
        boundedString(card["budgetState"], 256, "COCKPIT_PROJECTION_INVALID");
        const route = boundedString(card["route"], 2048, "COCKPIT_PROJECTION_INVALID");
        const scope = object(card["scope"], "COCKPIT_PROJECTION_INVALID");
        validateScope(scope);
        validateDashboardRoute(route, projectId, "project");
        if (scope["projectId"] !== card["projectId"] ||
            scope["projectName"] !== card["projectName"])
            throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    const queue = boundedArray(dashboard["queue"], 5000);
    const attentionIds = new Set();
    for (const [expectedOrder, entryValue] of queue.entries()) {
        const entry = object(entryValue, "COCKPIT_PROJECTION_INVALID");
        const attentionId = identifier(entry["attentionId"]);
        if (attentionIds.has(attentionId))
            throw new Error("COCKPIT_PROJECTION_INVALID");
        attentionIds.add(attentionId);
        positiveInteger(entry["generation"], "COCKPIT_PROJECTION_INVALID");
        identifier(entry["projectId"]);
        boundedString(entry["projectName"], 256, "COCKPIT_PROJECTION_INVALID");
        boundedString(entry["subject"], 1024, "COCKPIT_PROJECTION_INVALID");
        if (!ATTENTION_CATEGORIES.includes(entry["category"])) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if (!["info", "warning", "urgent"].includes(String(entry["severity"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        const route = boundedString(entry["route"], 2048, "COCKPIT_PROJECTION_INVALID");
        boundedString(entry["groupingKey"], 256, "COCKPIT_PROJECTION_INVALID");
        if (nonNegativeInteger(entry["order"]) !== expectedOrder) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if (typeof entry["actionable"] !== "boolean") {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        const scope = object(entry["scope"], "COCKPIT_PROJECTION_INVALID");
        validateScope(scope);
        const projectId = identifier(entry["projectId"]);
        validateDashboardRoute(route, projectId, "attention");
        if (scope["projectId"] !== projectId ||
            scope["projectName"] !== entry["projectName"])
            throw new Error("COCKPIT_PROJECTION_INVALID");
        if (entry["actionable"]) {
            if (!["approval", "approvalExpiring"].includes(String(entry["category"]))) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
            const approval = object(entry["approval"], "COCKPIT_PROJECTION_INVALID");
            identifier(approval["approvalId"]);
            if (approval["approvalId"] !== attentionId) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
            if (!["low", "medium", "high", "critical"].includes(String(approval["riskClass"]))) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
            approvalActionHash(approval["actionHash"]);
            boundedString(approval["expiresAt"], 64, "COCKPIT_PROJECTION_INVALID");
            boundedString(approval["requestedAction"], 16384, "COCKPIT_PROJECTION_INVALID");
            if (approval["evidenceCoordinate"] !== undefined) {
                boundedString(approval["evidenceCoordinate"], 2048, "COCKPIT_PROJECTION_INVALID");
            }
        }
        else if (entry["approval"] !== undefined) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
    }
    if (nonNegativeInteger(dashboard["totalAttentionCount"]) !== queue.length) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (projection["interventionTarget"] !== undefined) {
        const target = object(projection["interventionTarget"], "COCKPIT_PROJECTION_INVALID");
        identifier(target["targetId"]);
        positiveInteger(target["expectedVersion"], "COCKPIT_PROJECTION_INVALID");
    }
    return structuredClone(projection);
}
/** Require a non-null, non-array object; field validation remains the caller's responsibility. */
function object(value, code) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error(code);
    }
    return value;
}
/** Require nonempty, NUL-free text within the field's character limit. */
function boundedString(value, max, code) {
    if (typeof value !== "string" ||
        value.length === 0 ||
        value.length > max ||
        value.includes("\0")) {
        throw new Error(code);
    }
    return value;
}
/** Accept bounded wire identifiers using the shared alphanumeric, dot, underscore, colon, and hyphen alphabet. */
function identifier(value) {
    const text = boundedString(value, 128, "COCKPIT_PROJECTION_INVALID");
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(text)) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    return text;
}
/** Bound collection length without copying or validating individual entries. */
function boundedArray(value, max) {
    if (!Array.isArray(value) || value.length > max) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    return value;
}
/** Require a nonnegative safe integer for counters and sequence values. */
function nonNegativeInteger(value) {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    return value;
}
/** Require a positive safe integer using the caller's stable error code. */
function positiveInteger(value, code) {
    if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error(code);
    }
    return value;
}
/** Validate the visible roster and, when present, delegate persisted team configuration to its record parser. */
function validateWorkspaceTeam(value) {
    const team = object(value, "COCKPIT_PROJECTION_INVALID");
    const manager = team["manager"];
    if (manager !== undefined)
        validateWorkspaceAgent(manager);
    const consultants = boundedArray(team["consultants"], 32);
    for (const consultant of consultants)
        validateWorkspaceAgent(consultant);
    if (team["configuration"] !== undefined)
        parseWorkspaceTeam(value);
}
/** Validate display identity and optional runtime kind; this does not probe runtime availability. */
function validateWorkspaceAgent(value) {
    const agent = object(value, "COCKPIT_PROJECTION_INVALID");
    identifier(agent["id"]);
    boundedString(agent["name"], 128, "COCKPIT_PROJECTION_INVALID");
    boundedString(agent["role"], 128, "COCKPIT_PROJECTION_INVALID");
    const color = boundedString(agent["color"], 7, "COCKPIT_PROJECTION_INVALID");
    if (!/^#[0-9a-f]{6}$/iu.test(color)) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    const runtimeKind = agent["runtimeKind"];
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
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
}
/** Reject repeated event identities within one committed-entry collection. */
function uniqueEventIds(entries) {
    const eventIds = new Set();
    for (const value of entries) {
        const eventId = identifier(object(value, "COCKPIT_PROJECTION_INVALID")["eventId"]);
        if (eventIds.has(eventId)) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        eventIds.add(eventId);
    }
}
/** Validate the selected committed-entry variant, including message attribution, reply previews, and typed Task-update metadata. */
function validateCommittedEntry(value) {
    const item = object(value, "COCKPIT_PROJECTION_INVALID");
    identifier(item["eventId"]);
    identifier(item["channelId"]);
    boundedString(item["committedAt"], 64, "COCKPIT_PROJECTION_INVALID");
    for (const provisionalId of boundedArray(item["reconcilesProvisionalIds"], 500)) {
        identifier(provisionalId);
    }
    if (![
        "message",
        "speechAct",
        "toolGroup",
        "stateTransition",
        "approval",
        "error",
        "final",
    ].includes(String(item["kind"]))) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (item["taskUpdate"] !== undefined && item["kind"] !== "message")
        throw new Error("COCKPIT_PROJECTION_INVALID");
    if (item["kind"] === "message") {
        identifier(item["messageId"]);
        boundedString(item["body"], 64 * 1024, "COCKPIT_PROJECTION_INVALID");
        if (item["replyPreview"] !== undefined) {
            const preview = object(item["replyPreview"], "COCKPIT_PROJECTION_INVALID");
            identifier(preview["messageId"]);
            if (preview["unavailable"] === true) {
                if (Object.keys(preview).some((key) => !["messageId", "unavailable"].includes(key)))
                    throw new Error("COCKPIT_PROJECTION_INVALID");
            }
            else {
                if (preview["unavailable"] !== undefined && preview["unavailable"] !== false)
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                boundedString(preview["senderName"], 256, "COCKPIT_PROJECTION_INVALID");
                boundedString(preview["excerpt"], 241, "COCKPIT_PROJECTION_INVALID");
                if (typeof preview["committedAt"] !== "string" || !Number.isFinite(Date.parse(preview["committedAt"])))
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                if (preview["attachment"] !== undefined)
                    validateAttachmentReference(object(preview["attachment"], "COCKPIT_PROJECTION_INVALID"));
            }
        }
        if (item["attachments"] !== undefined) {
            for (const attachment of boundedArray(item["attachments"], 10)) {
                validateAttachmentReference(object(attachment, "COCKPIT_PROJECTION_INVALID"));
            }
        }
        const author = object(item["author"], "COCKPIT_PROJECTION_INVALID");
        if (author["kind"] !== "human" && author["kind"] !== "agent") {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if (item["taskUpdate"] !== undefined) {
            const update = object(item["taskUpdate"], "COCKPIT_PROJECTION_INVALID");
            if (author["kind"] !== "agent" || Object.keys(update).some((key) => !["kind", "workItemId", "workItemTitle", "summary", "audience", "repositoryDelivery"].includes(key)) ||
                (update["repositoryDelivery"] !== undefined && (update["kind"] !== "submission" ||
                    typeof update["repositoryDelivery"] !== "string" ||
                    !["committed", "uncommitted"].includes(String(update["repositoryDelivery"])))) ||
                (update["audience"] !== undefined && update["audience"] !== "human") ||
                typeof update["kind"] !== "string" ||
                !["progress", "blocked", "question", "proposal", "submission"].includes(String(update["kind"]))) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
            identifier(update["workItemId"]);
            boundedString(update["summary"], 4096, "COCKPIT_PROJECTION_INVALID");
            if (update["workItemTitle"] !== undefined)
                boundedString(update["workItemTitle"], 1024, "COCKPIT_PROJECTION_INVALID");
        }
        boundedString(author["displayName"], 256, "COCKPIT_PROJECTION_INVALID");
        if (author["kind"] === "agent") {
            const attribution = object(author["attribution"], "COCKPIT_PROJECTION_INVALID");
            if (attribution["logicalAgentId"] !== undefined) {
                identifier(attribution["logicalAgentId"]);
            }
            boundedString(attribution["logicalRole"], 256, "COCKPIT_PROJECTION_INVALID");
            positiveInteger(attribution["attemptNumber"], "COCKPIT_PROJECTION_INVALID");
            boundedString(attribution["executor"], 256, "COCKPIT_PROJECTION_INVALID");
            const hasRuntimeKind = attribution["runtimeKind"] !== undefined;
            const hasConfiguredModel = attribution["configuredModel"] !== undefined;
            if (hasRuntimeKind !== hasConfiguredModel) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
            if (hasRuntimeKind) {
                if (attribution["runtimeKind"] !== "codex-cli"
                    && attribution["runtimeKind"] !== "claude-code-cli"
                    && attribution["runtimeKind"] !== "github-copilot-cli"
                    && attribution["runtimeKind"] !== "gemini-cli"
                    && attribution["runtimeKind"] !== "qwen-code-cli"
                    && attribution["runtimeKind"] !== "muse-code-cli"
                    && attribution["runtimeKind"] !== "grok-build-cli"
                    && attribution["runtimeKind"] !== "openrouter-api"
                    && attribution["runtimeKind"] !== "custom-api"
                    && attribution["runtimeKind"] !== "nvidia-kimi-api"
                    && attribution["runtimeKind"] !== "ollama-local") {
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                }
                boundedString(attribution["configuredModel"], 128, "COCKPIT_PROJECTION_INVALID");
            }
            if (attribution["executionLocation"] !== "local" &&
                attribution["executionLocation"] !== "cloud") {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
        }
        if (item["provenance"] !== undefined &&
            !["tool", "web", "repository", "provider"].includes(String(item["provenance"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        return;
    }
    if (item["kind"] === "speechAct") {
        if (![
            "proposal",
            "claim",
            "evidence",
            "objection",
            "question",
            "decision",
            "dissent",
        ].includes(String(item["speechAct"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        boundedString(item["summary"], 16384, "COCKPIT_PROJECTION_INVALID");
        identifier(item["sourceMessageId"]);
        return;
    }
    if (item["kind"] === "toolGroup") {
        identifier(item["groupId"]);
        boundedString(item["label"], 1024, "COCKPIT_PROJECTION_INVALID");
        for (const callValue of boundedArray(item["calls"], 1000)) {
            const call = object(callValue, "COCKPIT_PROJECTION_INVALID");
            identifier(call["callId"]);
            boundedString(call["toolName"], 512, "COCKPIT_PROJECTION_INVALID");
            boundedString(call["inputSummary"], 16384, "COCKPIT_PROJECTION_INVALID");
            boundedString(call["resultSummary"], 16384, "COCKPIT_PROJECTION_INVALID");
            if (!["tool", "web", "repository", "provider"].includes(String(call["provenance"]))) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
        }
        return;
    }
    if (item["kind"] === "stateTransition") {
        boundedString(item["subjectLabel"], 1024, "COCKPIT_PROJECTION_INVALID");
        boundedString(item["transitionLabel"], 1024, "COCKPIT_PROJECTION_INVALID");
        return;
    }
    if (item["kind"] === "approval") {
        identifier(item["approvalId"]);
        positiveInteger(item["version"], "COCKPIT_PROJECTION_INVALID");
        if (!["pending", "approved", "denied", "changesRequested", "expired"].includes(String(item["status"])) ||
            !["low", "medium", "high", "critical"].includes(String(item["riskClass"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        boundedString(item["expiresAt"], 64, "COCKPIT_PROJECTION_INVALID");
        boundedString(item["requestedAction"], 16384, "COCKPIT_PROJECTION_INVALID");
        boundedString(item["scopeLabel"], 1024, "COCKPIT_PROJECTION_INVALID");
        if (item["evidenceCoordinate"] !== undefined) {
            boundedString(item["evidenceCoordinate"], 2048, "COCKPIT_PROJECTION_INVALID");
        }
        return;
    }
    if (item["kind"] === "error") {
        identifier(item["stableCode"]);
        boundedString(item["summary"], 16384, "COCKPIT_PROJECTION_INVALID");
        return;
    }
    boundedString(item["summary"], 16384, "COCKPIT_PROJECTION_INVALID");
}
/** Select bounded attachment metadata; content existence, digest verification, and media detection happen elsewhere. */
function validateAttachmentReference(attachment) {
    return {
        attachmentId: identifier(attachment["attachmentId"]),
        versionId: identifier(attachment["versionId"]),
        safeName: boundedString(attachment["safeName"], 255, "COCKPIT_ATTACHMENT_INVALID_RESPONSE"),
        detectedMediaType: boundedString(attachment["detectedMediaType"], 256, "COCKPIT_ATTACHMENT_INVALID_RESPONSE"),
        byteLength: positiveInteger(attachment["byteLength"], "COCKPIT_ATTACHMENT_INVALID_RESPONSE"),
        contentDigest: boundedString(attachment["contentDigest"], 96, "COCKPIT_ATTACHMENT_INVALID_RESPONSE"),
    };
}
/** Require an earlier-page cursor exactly when more history is advertised, returning only pagination fields. */
function validateChatHistoryWindow(value, code) {
    const history = object(value, code);
    if (typeof history["hasEarlier"] !== "boolean")
        throw new Error(code);
    const before = history["before"];
    if (history["hasEarlier"] && before === undefined)
        throw new Error(code);
    if (!history["hasEarlier"] && before !== undefined)
        throw new Error(code);
    return {
        hasEarlier: history["hasEarlier"],
        ...(before === undefined ? {} : { before: identifier(before) }),
    };
}
/** Check bounded discussion rounds, contribution limits, and agreement between the latest mode and follow-up command. */
function validateChatrooms(value) {
    /** Raise the stable cockpit error used by the local chatroom validators. */
    const fail = () => { throw new Error("COCKPIT_PROJECTION_INVALID"); };
    /** Require a non-null, non-array object; field validation remains the caller's responsibility. */
    const object = (v) => {
        if (!v || typeof v !== "object" || Array.isArray(v))
            return fail();
        return v;
    };
    /** Require a chatroom collection within its advertised size bound. */
    const array = (v, max) => {
        if (!Array.isArray(v) || v.length > max)
            return fail();
        return v;
    };
    /** Check bounded, nonempty chatroom text without interpreting its content. */
    const string = (v, max) => {
        if (typeof v !== "string" || v.length === 0 || v.length > max || v.includes("\0"))
            fail();
    };
    /** Check a positive safe chatroom counter against its field-specific maximum. */
    const integer = (v, max) => {
        if (!Number.isSafeInteger(v) || Number(v) < 1 || Number(v) > max)
            fail();
    };
    /** Require a supported discussion mode and its matching display label when supplied. */
    const mode = (v) => {
        const labels = { debate: "Debate", discuss: "Discussion", research: "Research" };
        if (v["mode"] !== undefined && !Object.hasOwn(labels, String(v["mode"])))
            fail();
        if (v["modeLabel"] !== undefined && (v["mode"] === undefined ||
            v["modeLabel"] !== labels[v["mode"]]))
            fail();
    };
    /** Check bounded source references and versioned citations without resolving their targets. */
    const references = (v) => {
        if (v["sources"] !== undefined)
            for (const raw of array(v["sources"], 16)) {
                const source = object(raw);
                string(source["title"], 512);
                string(source["ref"], 2048);
            }
        if (v["citedContributions"] !== undefined)
            for (const raw of array(v["citedContributions"], 32)) {
                const cite = object(raw);
                string(cite["recordId"], 128);
                integer(cite["version"], Number.MAX_SAFE_INTEGER);
            }
    };
    for (const raw of array(value, 4)) {
        const room = object(raw);
        mode(room);
        string(room["roomId"], 128);
        string(room["topic"], 1024);
        string(room["historyNotice"], 256);
        if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(String(room["roomId"])))
            fail();
        if (room["followUpCommand"] !== "/chatroom " + room["roomId"] + " " &&
            room["followUpCommand"] !== "Continue team room " + room["roomId"] + ": " &&
            (room["mode"] === undefined || room["followUpCommand"] !== "/" + room["mode"] + " " + room["roomId"] + " "))
            fail();
        const rounds = array(room["rounds"], 4);
        const latest = rounds.at(-1);
        if (latest !== undefined) {
            const current = object(latest);
            const currentMode = current["mode"] ?? "discuss";
            if (currentMode !== (room["mode"] ?? "discuss") ||
                (room["followUpCommand"] !== "/" + currentMode + " " + room["roomId"] + " " &&
                    room["followUpCommand"] !== "Continue team room " + room["roomId"] + ": " &&
                    !(currentMode !== "research" && room["followUpCommand"] === "/chatroom " + room["roomId"] + " ")))
                fail();
        }
        for (const item of rounds) {
            const round = object(item);
            mode(round);
            if (round["state"] !== undefined && (typeof round["state"] !== "string" ||
                !["active", "awaitingAcceptance", "needsDecision", "ended", "completed"].includes(round["state"])))
                fail();
            if (round["maxContributionsPerParticipant"] !== undefined)
                integer(round["maxContributionsPerParticipant"], 8);
            if (round["summary"] !== undefined) {
                const summary = object(round["summary"]);
                string(summary["recordId"], 128);
                integer(summary["version"], Number.MAX_SAFE_INTEGER);
                string(summary["authorLabel"], 512);
                string(summary["content"], 4096);
                references(summary);
            }
            string(round["sessionId"], 128);
            integer(round["round"], 1000);
            if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(String(round["sessionId"])))
                fail();
            string(round["topic"], 1024);
            string(round["deadline"], 32);
            if (!Number.isFinite(Date.parse(String(round["deadline"]))))
                fail();
            string(round["statusLabel"], 256);
            string(round["transcriptNotice"], 256);
            for (const item of array(round["participants"], 16)) {
                const participant = object(item);
                string(participant["agentId"], 512);
                string(participant["label"], 512);
                for (const key of ["opening", "peerReply", "completionEligible"])
                    if (typeof participant[key] !== "boolean")
                        fail();
                if (participant["contributionLimit"] !== undefined)
                    integer(participant["contributionLimit"], 8);
                if (participant["contributionCount"] !== undefined && (!Number.isSafeInteger(participant["contributionCount"]) ||
                    Number(participant["contributionCount"]) < 0 || Number(participant["contributionCount"]) > 8))
                    fail();
                if (participant["contributionCount"] !== undefined && participant["contributionLimit"] !== undefined &&
                    Number(participant["contributionCount"]) > Number(participant["contributionLimit"]))
                    fail();
                if (participant["brief"] !== undefined)
                    string(participant["brief"], 4096);
            }
            for (const item of array(round["contributions"], 128)) {
                const contribution = object(item);
                string(contribution["recordId"], 128);
                integer(contribution["version"], Number.MAX_SAFE_INTEGER);
                string(contribution["agentId"], 512);
                string(contribution["authorLabel"], 512);
                string(contribution["kind"], 64);
                string(contribution["content"], 4096);
                if (contribution["sequence"] !== undefined)
                    integer(contribution["sequence"], 8);
                references(contribution);
                if (contribution["inReplyTo"] !== undefined) {
                    const reply = object(contribution["inReplyTo"]);
                    string(reply["recordId"], 128);
                    integer(reply["version"], Number.MAX_SAFE_INTEGER);
                }
            }
        }
    }
}
/** Require work-item and conversation routes to name their advertised identities in the same project. */
function validateCorrespondenceRoutes(input) {
    const item = parseRoute(input.workItemRoute);
    const thread = parseRoute(input.threadRoute);
    if (!item.ok ||
        item.route.kind !== "workItem" ||
        item.route.workItemId !== input.workItemId ||
        !thread.ok ||
        thread.route.kind !== "channel" ||
        thread.route.channelId !== input.conversationId ||
        thread.route.projectId !== item.route.projectId) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
}
/** Validate provisional progress categories and bounded elapsed time without treating them as committed work state. */
function validateObservedActivity(value) {
    const detail = object(value, "COCKPIT_PROJECTION_INVALID");
    if (![
        "preparingResponse",
        "working",
        "runningCommand",
        "checking",
        "startingPreview",
    ].includes(String(detail["stage"]))) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (detail["elapsedMs"] !== undefined) {
        nonNegativeInteger(detail["elapsedMs"]);
        if (Number(detail["elapsedMs"]) > 86400000) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
    }
    for (const field of ["workItemId", "checkName", "diagnosticId"]) {
        if (detail[field] !== undefined) {
            boundedString(detail[field], 256, "COCKPIT_PROJECTION_INVALID");
        }
    }
    if (detail["commandCategory"] !== undefined
        && ![
            "filesystem",
            "build",
            "test",
            "browser",
            "versionControl",
            "other",
        ].includes(String(detail["commandCategory"]))) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
}
/** Validate assignment summaries and unique Task IDs; aggregate counts are checked as counters, not recomputed here. */
function validateActiveAgentWork(value) {
    const projection = object(value, "COCKPIT_PROJECTION_INVALID");
    boundedString(projection["asOfPosition"], 64, "COCKPIT_PROJECTION_INVALID");
    nonNegativeInteger(projection["activeAgentCount"]);
    nonNegativeInteger(projection["assignmentCount"]);
    const taskIds = new Set();
    for (const assignmentValue of boundedArray(projection["assignments"], 512)) {
        const assignment = object(assignmentValue, "COCKPIT_PROJECTION_INVALID");
        const agent = object(assignment["agent"], "COCKPIT_PROJECTION_INVALID");
        identifier(agent["id"]);
        boundedString(agent["name"], 256, "COCKPIT_PROJECTION_INVALID");
        boundedString(agent["role"], 256, "COCKPIT_PROJECTION_INVALID");
        boundedString(agent["color"], 64, "COCKPIT_PROJECTION_INVALID");
        const task = object(assignment["task"], "COCKPIT_PROJECTION_INVALID");
        const taskId = identifier(task["id"]);
        if (taskIds.has(taskId))
            throw new Error("COCKPIT_PROJECTION_INVALID");
        taskIds.add(taskId);
        boundedString(task["key"], 256, "COCKPIT_PROJECTION_INVALID");
        boundedString(task["title"], 4096, "COCKPIT_PROJECTION_INVALID");
        if (!ACTIVE_AGENT_TASK_STATES.includes(task["state"]) ||
            !ACTIVE_AGENT_TASK_ATTENTION.includes(task["attention"])) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if (task["featureTitle"] !== undefined) {
            boundedString(task["featureTitle"], 4096, "COCKPIT_PROJECTION_INVALID");
        }
    }
}
const ACTIVE_AGENT_TASK_STATES = [
    "READY",
    "CLAIMED",
    "IN_PROGRESS",
    "VERIFYING",
    "RESOLVED",
];
const ACTIVE_AGENT_TASK_ATTENTION = [
    "NORMAL",
    "NEEDS_INPUT",
    "AT_RISK",
    "BLOCKED",
    "STALE",
    "ESCALATED",
];
/** Check roster and Task uniqueness, stream attribution, tool groups, and attempt-bound outputs against the supplied project identity. */
function validateAgentActivity(value, projectId) {
    const projection = object(value, "COCKPIT_PROJECTION_INVALID");
    boundedString(projection["asOfPosition"], 64, "COCKPIT_PROJECTION_INVALID");
    nonNegativeInteger(projection["rosterCount"]);
    nonNegativeInteger(projection["activeAgentCount"]);
    const agents = boundedArray(projection["agents"], 256);
    if (projection["rosterCount"] !== agents.length ||
        Number(projection["activeAgentCount"]) > agents.length) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    const agentIds = new Map();
    const taskIds = new Set();
    for (const agentValue of agents) {
        const entry = object(agentValue, "COCKPIT_PROJECTION_INVALID");
        const agent = object(entry["agent"], "COCKPIT_PROJECTION_INVALID");
        const agentId = identifier(agent["id"]);
        if (agentIds.has(agentId))
            throw new Error("COCKPIT_PROJECTION_INVALID");
        agentIds.set(agentId, boundedString(agent["name"], 256, "COCKPIT_PROJECTION_INVALID"));
        boundedString(agent["role"], 256, "COCKPIT_PROJECTION_INVALID");
        boundedString(agent["color"], 64, "COCKPIT_PROJECTION_INVALID");
        if (agent["runtimeKind"] !== undefined &&
            ![
                "codex-cli",
                "claude-code-cli",
                "github-copilot-cli",
                "gemini-cli",
                "qwen-code-cli",
                "muse-code-cli",
                "grok-build-cli",
                "openrouter-api",
                "custom-api",
                "nvidia-kimi-api",
                "ollama-local",
            ].includes(String(agent["runtimeKind"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        for (const field of ["configuredModel", "executionBackendId"]) {
            if (agent[field] !== undefined) {
                boundedString(agent[field], 256, "COCKPIT_PROJECTION_INVALID");
            }
        }
        if (!["manager", "consultant"].includes(String(entry["responsibility"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if (!AGENT_ACTIVITY_STATUSES.includes(entry["status"])) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        nonNegativeInteger(entry["activeTaskCount"]);
        const tasks = boundedArray(entry["tasks"], 512);
        if (entry["activeTaskCount"] !== tasks.length) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        for (const taskValue of tasks) {
            const task = object(taskValue, "COCKPIT_PROJECTION_INVALID");
            const taskId = identifier(task["id"]);
            if (taskIds.has(taskId))
                throw new Error("COCKPIT_PROJECTION_INVALID");
            taskIds.add(taskId);
            boundedString(task["key"], 256, "COCKPIT_PROJECTION_INVALID");
            boundedString(task["title"], 4096, "COCKPIT_PROJECTION_INVALID");
            if (!ACTIVE_AGENT_TASK_STATES.includes(task["state"]) ||
                !ACTIVE_AGENT_TASK_ATTENTION.includes(task["attention"])) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
            if (task["featureTitle"] !== undefined) {
                boundedString(task["featureTitle"], 4096, "COCKPIT_PROJECTION_INVALID");
            }
            // ADR-276: only an in-progress Task has a running turn or waits for a subagent slot.
            if (task["execution"] !== undefined &&
                (task["state"] !== "IN_PROGRESS" || !["running", "queued"].includes(String(task["execution"])))) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
            if (task["executionAgentId"] !== undefined) identifier(task["executionAgentId"]);
            const phase = task["executionPhase"];
            if (phase !== undefined) {
                const expected = phase === "localModel" || phase === "resource" ? "queued"
                    : phase === "starting" ? "running" : phase === "recovering" ? task["execution"] : undefined;
                if (task["state"] !== (phase === "managerReview" ? "VERIFYING" : "IN_PROGRESS") ||
                    task["execution"] !== expected || (phase === "recovering" && task["execution"] === "queued")) {
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                }
            }
            if (task["timing"] !== undefined) {
                const timing = object(task["timing"], "COCKPIT_PROJECTION_INVALID");
                const basis = timing["basis"];
                if (!Number.isFinite(Date.parse(String(timing["since"]))) ||
                    (basis === "queue" && task["execution"] !== "queued") ||
                    (basis === "admission" && task["execution"] !== "running" && phase !== "preparing" && phase !== "recovering") ||
                    (basis === "activity" && task["currentActivity"]?.["occurredAt"] !== timing["since"]) ||
                    (basis === "report" && task["report"]?.["reportedAt"] !== timing["since"]) ||
                    (basis === "wait" && task["wait"] === undefined)) {
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                }
            }
            // A Task's own stop control names its exact running subagent attempt.
            if (task["control"] !== undefined) {
                const control = object(task["control"], "COCKPIT_PROJECTION_INVALID");
                identifier(control["agentId"]);
                identifier(control["agentAttemptId"]);
                if (control["version"] !== 1 || task["execution"] !== "running") {
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                }
            }
            if (task["retry"] !== undefined) {
                const retry = object(task["retry"], "COCKPIT_PROJECTION_INVALID");
                identifier(retry["workItemId"]); identifier(retry["agentId"]); identifier(retry["agentAttemptId"]);
                positiveInteger(retry["expectedVersion"], "COCKPIT_PROJECTION_INVALID");
                if (entry["responsibility"] !== "consultant" || task["state"] !== "IN_PROGRESS" || task["execution"] !== undefined ||
                    task["control"] !== undefined || retry["workItemId"] !== taskId || retry["agentId"] !== task["executionAgentId"]) {
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                }
            }
            if (task["currentActivity"] !== undefined) {
                const activity = object(task["currentActivity"], "COCKPIT_PROJECTION_INVALID");
                boundedString(activity["label"], 1200, "COCKPIT_PROJECTION_INVALID");
                boundedString(activity["occurredAt"], 64, "COCKPIT_PROJECTION_INVALID");
                if (task["execution"] !== "running" || task["control"] === undefined ||
                    !Number.isFinite(Date.parse(String(activity["occurredAt"])))) {
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                }
            }
        }
        if (typeof entry["narrativeTruncated"] !== "boolean") {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        validateAgentActivityTextEntries(entry["narrative"], 80, "narrativeId");
        const liveStreamValue = entry["liveStream"];
        const liveStreamTruncated = entry["liveStreamTruncated"];
        if ((liveStreamValue === undefined) !== (liveStreamTruncated === undefined) ||
            (liveStreamTruncated !== undefined && typeof liveStreamTruncated !== "boolean")) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if (liveStreamValue !== undefined) {
            // ADR-297 retains up to 60 messages and 120 tool entries per profile.
            const liveStream = validateAgentActivityTextEntries(liveStreamValue, 180, "streamId");
            for (const streamValue of liveStream) {
                const streamEntry = object(streamValue, "COCKPIT_PROJECTION_INVALID");
                const kind = String(streamEntry["kind"]);
                if (![
                    "modelOutput",
                    "workNote",
                    "assistantVisible",
                    "publicCommentary",
                    "runtimeStatus",
                    "toolActivity",
                ].includes(kind)) {
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                }
                if ((["assistantVisible", "publicCommentary", "runtimeStatus", "toolActivity"].includes(kind)) &&
                    (streamEntry["source"] !== "runtime" ||
                        streamEntry["provisional"] !== true ||
                        !["working", "succeeded", "failed"].includes(String(streamEntry["status"]))))
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                if (streamEntry["truncated"] !== undefined &&
                    typeof streamEntry["truncated"] !== "boolean")
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                if (kind === "toolActivity") {
                    for (const key of ["toolName", "mcpServerName"]) {
                        if (streamEntry[key] !== undefined &&
                            !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u.test(boundedString(streamEntry[key], 128, "COCKPIT_PROJECTION_INVALID"))) {
                            throw new Error("COCKPIT_PROJECTION_INVALID");
                        }
                    }
                    if (streamEntry["toolDisplayName"] !== undefined &&
                        (boundedString(streamEntry["toolDisplayName"], 96, "COCKPIT_PROJECTION_INVALID").match(/[\r\n\0]/u) !== null))
                        throw new Error("COCKPIT_PROJECTION_INVALID");
                    if (streamEntry["durationMs"] !== undefined &&
                        (!Number.isSafeInteger(streamEntry["durationMs"]) ||
                            Number(streamEntry["durationMs"]) < 0 ||
                            Number(streamEntry["durationMs"]) > 86400000))
                        throw new Error("COCKPIT_PROJECTION_INVALID");
                    // A failed call's reason: codes and an argument's name only, never values or output.
                    if (streamEntry["toolFailure"] !== undefined) {
                        const failure = object(streamEntry["toolFailure"], "COCKPIT_PROJECTION_INVALID");
                        if (streamEntry["status"] !== "failed" ||
                            !/^[A-Z][A-Z0-9_]{2,63}$/u.test(boundedString(failure["reasonCode"], 64, "COCKPIT_PROJECTION_INVALID")) ||
                            (failure["field"] !== undefined &&
                                !/^[A-Za-z_][A-Za-z0-9_]{0,31}(?:\.[A-Za-z_][A-Za-z0-9_]{0,31}){0,5}$/u.test(boundedString(failure["field"], 200, "COCKPIT_PROJECTION_INVALID"))) ||
                            (failure["issues"] !== undefined &&
                                (!Number.isSafeInteger(failure["issues"]) || Number(failure["issues"]) < 1 || Number(failure["issues"]) > 999)))
                            throw new Error("COCKPIT_PROJECTION_INVALID");
                    }
                }
            }
            validateAgentToolGroups(liveStream);
        }
        if (entry["observed"] !== undefined) {
            validateObservedActivity(entry["observed"]);
        }
        if (entry["control"] !== undefined) {
            const control = object(entry["control"], "COCKPIT_PROJECTION_INVALID");
            identifier(control["agentAttemptId"]);
            if (control["agentId"] !== undefined)
                identifier(control["agentId"]);
            if (control["version"] !== 1) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
        }
        if (entry["workingOutput"] !== undefined) {
            const workingOutput = object(entry["workingOutput"], "COCKPIT_PROJECTION_INVALID");
            const attemptId = identifier(workingOutput["agentAttemptId"]);
            const files = boundedArray(workingOutput["files"], 128);
            for (const path of files) {
                boundedString(path, 2048, "COCKPIT_PROJECTION_INVALID");
            }
            nonNegativeInteger(workingOutput["fileCount"]);
            if (Number(workingOutput["fileCount"]) < files.length ||
                entry["control"] === undefined ||
                object(entry["control"], "COCKPIT_PROJECTION_INVALID")["agentAttemptId"] !== attemptId) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
        }
        for (const field of ["observedAt", "reasonCode"]) {
            if (entry[field] !== undefined) {
                boundedString(entry[field], 128, "COCKPIT_PROJECTION_INVALID");
            }
        }
    }
    if (projection["teamActivity"] !== undefined) {
        const team = object(projection["teamActivity"], "COCKPIT_PROJECTION_INVALID");
        if (Object.keys(team).some((key) => !["projectId", "entries", "truncated"].includes(key)) ||
            identifier(team["projectId"]) !== projectId || typeof team["truncated"] !== "boolean") {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        const ids = new Set();
        for (const value of boundedArray(team["entries"], 32)) {
            const row = object(value, "COCKPIT_PROJECTION_INVALID");
            const id = identifier(row["activityId"]);
            const agentId = identifier(row["agentId"]);
            if (Object.keys(row).some((key) => !["activityId", "agentId", "agentName", "label", "kind", "status", "occurredAt"].includes(key)) ||
                ids.has(id) || !agentIds.has(agentId) || agentIds.get(agentId) !== row["agentName"] ||
                (row["kind"] !== "tool" && row["kind"] !== "task" && row["kind"] !== "recovery") ||
                !["working", "succeeded", "failed"].includes(row["status"]) ||
                (row["kind"] === "task" && row["status"] !== "succeeded"))
                throw new Error("COCKPIT_PROJECTION_INVALID");
            ids.add(id);
            boundedString(row["agentName"], 256, "COCKPIT_PROJECTION_INVALID");
            boundedString(row["label"], 1200, "COCKPIT_PROJECTION_INVALID");
            boundedString(row["occurredAt"], 64, "COCKPIT_PROJECTION_INVALID");
        }
    }
}
const AGENT_ACTIVITY_STATUSES = [
    "idle",
    "recovering",
    "starting",
    "ready",
    "responding",
    "assigned",
    "working",
    "checking",
    "awaitingReview",
    "attention",
    "failed",
];
/** Validate bounded narrative or stream rows with unique IDs and an admitted source, returning the original collection. */
function validateAgentActivityTextEntries(value, maximum, idField) {
    const entries = boundedArray(value, maximum);
    const ids = new Set();
    for (const entryValue of entries) {
        const entry = object(entryValue, "COCKPIT_PROJECTION_INVALID");
        const id = identifier(entry[idField]);
        if (ids.has(id))
            throw new Error("COCKPIT_PROJECTION_INVALID");
        ids.add(id);
        boundedString(entry["committedAt"], 128, "COCKPIT_PROJECTION_INVALID");
        boundedString(entry["body"], 24000, "COCKPIT_PROJECTION_INVALID");
        if (!["projectChat", "taskChat", "runtime"].includes(String(entry["source"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if (entry["workItemId"] !== undefined)
            identifier(entry["workItemId"]);
    }
    return entries;
}
/** Require contiguous tool-group members and summary counts matching their failed and running statuses. */
function validateAgentToolGroups(entries) {
    const groupIds = new Set();
    for (let index = 0; index < entries.length; index += 1) {
        const first = object(entries[index], "COCKPIT_PROJECTION_INVALID");
        if (first["toolGroupId"] === undefined && first["toolGroup"] === undefined)
            continue;
        const groupId = identifier(first["toolGroupId"]);
        const group = object(first["toolGroup"], "COCKPIT_PROJECTION_INVALID");
        const toolCount = nonNegativeInteger(group["toolCount"]);
        const failedCount = nonNegativeInteger(group["failedCount"]);
        const runningCount = nonNegativeInteger(group["runningCount"]);
        const summary = boundedString(group["summary"], 128, "COCKPIT_PROJECTION_INVALID");
        if (first["kind"] !== "toolActivity" || groupId !== first["streamId"] || groupIds.has(groupId) ||
            toolCount < 2 || toolCount > 120 || failedCount + runningCount > toolCount ||
            index + toolCount > entries.length || /[\r\n]/u.test(summary)) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        groupIds.add(groupId);
        let observedFailed = 0;
        let observedRunning = 0;
        for (let offset = 0; offset < toolCount; offset += 1) {
            const member = object(entries[index + offset], "COCKPIT_PROJECTION_INVALID");
            if (member["kind"] !== "toolActivity" || member["toolGroupId"] !== groupId ||
                member["workItemId"] !== first["workItemId"] ||
                (offset > 0 && member["toolGroup"] !== undefined)) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
            if (member["status"] === "failed")
                observedFailed += 1;
            if (member["status"] === "working")
                observedRunning += 1;
        }
        if (failedCount !== observedFailed || runningCount !== observedRunning) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        index += toolCount - 1;
    }
}
/** Check delivery metadata and reconcile collapsed, listed, and omitted file counts without opening output files. */
function validateDeliverySummary(value) {
    const delivery = object(value, "COCKPIT_PROJECTION_INVALID");
    if (delivery["output"] !== undefined)
        validateSubmittedOutputReference(delivery["output"]);
    if (delivery["agentId"] !== undefined) {
        identifier(delivery["agentId"]);
    }
    if (delivery["sourceMessageId"] !== undefined) {
        identifier(delivery["sourceMessageId"]);
    }
    for (const field of ["title", "summary"]) {
        boundedString(delivery[field], 24000, "COCKPIT_PROJECTION_INVALID");
    }
    const files = boundedArray(delivery["files"], 128);
    for (const path of files) {
        boundedString(path, 2048, "COCKPIT_PROJECTION_INVALID");
    }
    nonNegativeInteger(delivery["fileCount"]);
    if (delivery["filesUnavailable"] !== undefined && typeof delivery["filesUnavailable"] !== "boolean") {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (Number(delivery["fileCount"]) < files.length) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (delivery["filePreview"] !== undefined) {
        const preview = object(delivery["filePreview"], "COCKPIT_PROJECTION_INVALID");
        const collapsed = boundedArray(preview["collapsedFiles"], 3);
        nonNegativeInteger(preview["moreFileCount"]);
        nonNegativeInteger(preview["omittedFileCount"]);
        if (collapsed.length !== Math.min(files.length, 3) ||
            collapsed.some((path, index) => path !== files[index]) ||
            preview["moreFileCount"] !== files.length - collapsed.length ||
            preview["omittedFileCount"] !== Number(delivery["fileCount"]) - files.length) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
    }
}
/** Validate the displayed controller snapshot; lease ownership and permission checks belong to command handling. */
function validateDesktopControl(value) {
    const control = object(value, "COCKPIT_PROJECTION_INVALID");
    boundedString(control["desktopId"], 128, "COCKPIT_PROJECTION_INVALID");
    if (!["free", "controlled"].includes(String(control["state"]))) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    nonNegativeInteger(control["waiters"]);
    boundedString(control["observedAt"], 64, "COCKPIT_PROJECTION_INVALID");
    if (control["controller"] !== undefined) {
        const controller = object(control["controller"], "COCKPIT_PROJECTION_INVALID");
        boundedString(controller["agentId"], 256, "COCKPIT_PROJECTION_INVALID");
        boundedString(controller["attemptId"], 256, "COCKPIT_PROJECTION_INVALID");
        if (controller["taskTitle"] !== undefined) {
            boundedString(controller["taskTitle"], 4096, "COCKPIT_PROJECTION_INVALID");
        }
    }
}
/** Bound requirement-review content and impact collections and validate hash spelling without recomputing hashes. */
function validateRequirementReview(value) {
    const review = object(value, "COCKPIT_PROJECTION_INVALID");
    if (JSON.stringify(review).length > 512 * 1024)
        throw new Error("COCKPIT_PROJECTION_INVALID");
    identifier(review["requirementSetId"]);
    positiveInteger(review["aggregateVersion"], "COCKPIT_PROJECTION_INVALID");
    const version = object(review["version"], "COCKPIT_PROJECTION_INVALID");
    identifier(version["id"]);
    positiveInteger(version["ordinal"], "COCKPIT_PROJECTION_INVALID");
    const content = object(version["content"], "COCKPIT_PROJECTION_INVALID");
    boundedString(content["desiredOutcome"], 64 * 1024, "COCKPIT_PROJECTION_INVALID");
    for (const section of ["functionalRequirements", "nonfunctionalRequirements", "openQuestions", "acceptanceCriteria", "assumptions", "sources"]) {
        boundedArray(content[section], 4096);
    }
    const semanticDiff = object(review["semanticDiff"], "COCKPIT_PROJECTION_INVALID");
    boundedArray(semanticDiff["changes"], 16384);
    for (const field of ["semanticDiffHash", "impactHash", "actionHash"]) {
        if (!/^(?:sha256:)?[a-f0-9]{64}$/u.test(String(review[field]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
    }
    const impact = object(review["impact"], "COCKPIT_PROJECTION_INVALID");
    boundedString(impact["asOf"], 8192, "COCKPIT_PROJECTION_INVALID");
    for (const field of [
        "affectedPlanVersionIds", "affectedPlanTaskIds", "affectedWorkItemIds",
        "affectedAttemptIds", "affectedCheckIds", "affectedEvidenceIds",
        "scheduleEffects", "budgetEffects", "reworkRefs", "riskRefs",
        "approvalRefs", "safeBoundaryHolds", "unknownCategories",
    ])
        boundedArray(impact[field], 4096);
    const blockers = object(review["blockers"], "COCKPIT_PROJECTION_INVALID");
    boundedArray(blockers["missingRequiredSourceKeys"], 4096);
}
/** Check plan identity, requirement binding, nonempty planning collections, and hash format within the review size limit. */
function validatePlanReview(value) {
    const review = object(value, "COCKPIT_PROJECTION_INVALID");
    if (JSON.stringify(review).length > 512 * 1024)
        throw new Error("COCKPIT_PROJECTION_INVALID");
    identifier(review["planId"]);
    positiveInteger(review["aggregateVersion"], "COCKPIT_PROJECTION_INVALID");
    for (const field of ["contentHash", "actionHash"]) {
        if (!/^(?:sha256:)?[a-f0-9]{64}$/u.test(String(review[field]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
    }
    const version = object(review["version"], "COCKPIT_PROJECTION_INVALID");
    identifier(version["id"]);
    positiveInteger(version["ordinal"], "COCKPIT_PROJECTION_INVALID");
    boundedString(version["proposedAt"], 128, "COCKPIT_PROJECTION_INVALID");
    const binding = object(version["requirementSetBinding"], "COCKPIT_PROJECTION_INVALID");
    identifier(binding["requirementSetId"]);
    identifier(binding["requirementSetVersionId"]);
    positiveInteger(binding["requirementSetOrdinal"], "COCKPIT_PROJECTION_INVALID");
    const content = object(version["content"], "COCKPIT_PROJECTION_INVALID");
    const milestones = boundedArray(content["milestones"], 512);
    const features = boundedArray(content["features"], 2048);
    const tasks = boundedArray(content["tasks"], 4096);
    if (milestones.length === 0 || features.length === 0 || tasks.length === 0) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    boundedArray(content["assumptions"], 4096);
    boundedArray(content["openQuestions"], 4096);
    if (content["risks"] !== undefined)
        boundedArray(content["risks"], 4096);
}
/** Check participant references and bounded rounds; pending independent reveal must not expose any responses. */
function validatePlanningStudios(value) {
    const ids = new Set();
    for (const studioValue of boundedArray(value, 8)) {
        const studio = object(studioValue, "COCKPIT_PROJECTION_INVALID");
        const id = identifier(studio["id"]);
        if (ids.has(id))
            throw new Error("COCKPIT_PROJECTION_INVALID");
        ids.add(id);
        boundedString(studio["asOfPosition"], 64, "COCKPIT_PROJECTION_INVALID");
        boundedString(studio["purpose"], 2048, "COCKPIT_PROJECTION_INVALID");
        boundedString(studio["question"], 4096, "COCKPIT_PROJECTION_INVALID");
        identifier(studio["requirementSetVersionId"]);
        if (!["active", "completed", "needsDecision"].includes(String(studio["status"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        const currentRound = positiveInteger(studio["currentRound"], "COCKPIT_PROJECTION_INVALID");
        const maxRounds = positiveInteger(studio["maxRounds"], "COCKPIT_PROJECTION_INVALID");
        if (maxRounds > 3 || currentRound > maxRounds) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        positiveInteger(studio["maxTokens"], "COCKPIT_PROJECTION_INVALID");
        nonNegativeInteger(studio["maxCostMinor"]);
        positiveInteger(studio["maxWallTimeMs"], "COCKPIT_PROJECTION_INVALID");
        boundedString(studio["stopCondition"], 512, "COCKPIT_PROJECTION_INVALID");
        if (typeof studio["independentRevealPending"] !== "boolean") {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        const participantIds = new Set();
        for (const participantValue of boundedArray(studio["participants"], 8)) {
            const participant = object(participantValue, "COCKPIT_PROJECTION_INVALID");
            const participantId = identifier(participant["agentId"]);
            if (participantIds.has(participantId))
                throw new Error("COCKPIT_PROJECTION_INVALID");
            participantIds.add(participantId);
            boundedString(participant["name"], 256, "COCKPIT_PROJECTION_INVALID");
            boundedString(participant["role"], 256, "COCKPIT_PROJECTION_INVALID");
            boundedString(participant["color"], 64, "COCKPIT_PROJECTION_INVALID");
            for (const perspective of boundedArray(participant["perspectives"], 32)) {
                boundedString(perspective, 256, "COCKPIT_PROJECTION_INVALID");
            }
        }
        for (const responseValue of boundedArray(studio["responses"], 24)) {
            const response = object(responseValue, "COCKPIT_PROJECTION_INVALID");
            identifier(response["responseId"]);
            const participantId = identifier(response["participantId"]);
            if (!participantIds.has(participantId))
                throw new Error("COCKPIT_PROJECTION_INVALID");
            const round = positiveInteger(response["round"], "COCKPIT_PROJECTION_INVALID");
            if (round > maxRounds)
                throw new Error("COCKPIT_PROJECTION_INVALID");
            boundedString(response["recommendation"], 4096, "COCKPIT_PROJECTION_INVALID");
            validatePlanningStudioFindings(response["findings"]);
            validatePlanningStudioFindings(response["risks"]);
            validatePlanningStudioFindings(response["openQuestions"]);
            if (response["dissent"] !== undefined) {
                const dissent = object(response["dissent"], "COCKPIT_PROJECTION_INVALID");
                boundedString(dissent["position"], 4096, "COCKPIT_PROJECTION_INVALID");
                boundedString(dissent["rationale"], 4096, "COCKPIT_PROJECTION_INVALID");
                for (const ref of boundedArray(dissent["evidenceRefs"], 32)) {
                    boundedString(ref, 512, "COCKPIT_PROJECTION_INVALID");
                }
            }
            boundedString(response["completedAt"], 64, "COCKPIT_PROJECTION_INVALID");
        }
        for (const failureValue of boundedArray(studio["failures"], 24)) {
            const failure = object(failureValue, "COCKPIT_PROJECTION_INVALID");
            if (!participantIds.has(identifier(failure["participantId"]))) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
            const round = positiveInteger(failure["round"], "COCKPIT_PROJECTION_INVALID");
            if (round > maxRounds)
                throw new Error("COCKPIT_PROJECTION_INVALID");
            boundedString(failure["reasonCode"], 128, "COCKPIT_PROJECTION_INVALID");
            boundedString(failure["failedAt"], 64, "COCKPIT_PROJECTION_INVALID");
        }
        boundedString(studio["createdAt"], 64, "COCKPIT_PROJECTION_INVALID");
        boundedString(studio["updatedAt"], 64, "COCKPIT_PROJECTION_INVALID");
        if (studio["completedAt"] !== undefined) {
            boundedString(studio["completedAt"], 64, "COCKPIT_PROJECTION_INVALID");
        }
        if (studio["independentRevealPending"] === true &&
            boundedArray(studio["responses"], 24).length > 0) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
    }
}
/** Bound finding statements and evidence references without resolving or assessing the evidence. */
function validatePlanningStudioFindings(value) {
    for (const findingValue of boundedArray(value, 32)) {
        const finding = object(findingValue, "COCKPIT_PROJECTION_INVALID");
        boundedString(finding["key"], 128, "COCKPIT_PROJECTION_INVALID");
        boundedString(finding["statement"], 4096, "COCKPIT_PROJECTION_INVALID");
        for (const ref of boundedArray(finding["evidenceRefs"], 32)) {
            boundedString(ref, 512, "COCKPIT_PROJECTION_INVALID");
        }
    }
}
/** Validate projected hierarchy rows, contracts, submissions, and resolution summaries; this does not resolve the dependency graph. */
function validateWorkHierarchy(value) {
    const hierarchy = object(value, "COCKPIT_PROJECTION_INVALID");
    identifier(hierarchy["asOfPosition"]);
    if (typeof hierarchy["truncated"] !== "boolean")
        throw new Error("COCKPIT_PROJECTION_INVALID");
    const items = hierarchy["items"];
    if (!Array.isArray(items)) throw new Error("COCKPIT_PROJECTION_INVALID");
    // ADR-375 keeps every open Task; only closed and cancelled history is count-bounded.
    let historicalItems = 0;
    for (const itemValue of items) {
        const item = object(itemValue, "COCKPIT_PROJECTION_INVALID");
        identifier(item["id"]);
        positiveInteger(item["version"], "COCKPIT_PROJECTION_INVALID");
        identifier(item["key"]);
        if (!["iteration", "feature", "task"].includes(String(item["level"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        boundedString(item["title"], 1024, "COCKPIT_PROJECTION_INVALID");
        boundedHierarchyText(item["description"], 64 * 1024);
        for (const field of ["kind", "waitKind", "attention"]) {
            boundedString(item[field], 128, "COCKPIT_PROJECTION_INVALID");
        }
        if (item["workKind"] !== null)
            boundedString(item["workKind"], 128, "COCKPIT_PROJECTION_INVALID");
        if (!["P0", "P1", "P2", "P3", "P4"].includes(String(item["priority"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if (![
            "BACKLOG",
            "READY",
            "CLAIMED",
            "IN_PROGRESS",
            "VERIFYING",
            "RESOLVED",
            "CLOSED",
            "CANCELLED",
        ].includes(String(item["state"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if ((item["state"] === "CLOSED" || item["state"] === "CANCELLED") && ++historicalItems > 5000) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if (item["waitReason"] !== null)
            boundedHierarchyText(item["waitReason"], 4096);
        if (item["overlay"] !== undefined) {
            const overlay = object(item["overlay"], "COCKPIT_PROJECTION_INVALID");
            if (![
                "waiting",
                "blocked",
                "atRisk",
                "stale",
            ].includes(String(overlay["kind"]))) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
            boundedString(overlay["reason"], 1024, "COCKPIT_PROJECTION_INVALID");
            boundedString(overlay["startedAt"], 64, "COCKPIT_PROJECTION_INVALID");
            const elapsed = object(overlay["elapsed"], "COCKPIT_PROJECTION_INVALID");
            nonNegativeInteger(elapsed["minutes"]);
            boundedString(elapsed["asOf"], 64, "COCKPIT_PROJECTION_INVALID");
        }
        if (item["correspondence"] !== undefined) {
            const correspondence = object(item["correspondence"], "COCKPIT_PROJECTION_INVALID");
            validateCorrespondenceRoutes({
                conversationId: identifier(correspondence["conversationId"]),
                workItemId: identifier(item["id"]),
                workItemRoute: boundedString(correspondence["workItemRoute"], 2048, "COCKPIT_PROJECTION_INVALID"),
                threadRoute: boundedString(correspondence["threadRoute"], 2048, "COCKPIT_PROJECTION_INVALID"),
            });
        }
        if (typeof item["reconciliationRequired"] !== "boolean")
            throw new Error("COCKPIT_PROJECTION_INVALID");
        validateHierarchyActor(item["assignedTo"]);
        validateHierarchyActor(item["assignedBy"]);
        for (const coordinate of [item["parentId"], item["iterationId"]]) {
            if (coordinate !== null)
                identifier(coordinate);
        }
        for (const dependency of boundedArray(item["dependencyWorkItemIds"], 1000)) {
            identifier(dependency);
        }
        if (!["linked", "legacyUnlinked"].includes(String(item["hierarchyStatus"])))
            throw new Error("COCKPIT_PROJECTION_INVALID");
        const progress = object(item["progress"], "COCKPIT_PROJECTION_INVALID");
        nonNegativeInteger(progress["completed"]);
        positiveInteger(progress["total"], "COCKPIT_PROJECTION_INVALID");
        percentage(progress["percent"]);
        validateExecutionContract(item["executionContract"]);
        for (const checkValue of boundedArray(item["checks"], 500)) {
            const check = object(checkValue, "COCKPIT_PROJECTION_INVALID");
            identifier(check["key"]);
            positiveInteger(check["version"], "COCKPIT_PROJECTION_INVALID");
            boundedString(check["phase"], 32, "COCKPIT_PROJECTION_INVALID");
            if (typeof check["required"] !== "boolean")
                throw new Error("COCKPIT_PROJECTION_INVALID");
            boundedString(check["state"], 32, "COCKPIT_PROJECTION_INVALID");
            boundedString(check["verifierKind"], 32, "COCKPIT_PROJECTION_INVALID");
            for (const evidenceId of boundedArray(check["evidenceIds"], 1000))
                identifier(evidenceId);
        }
        boundedArray(item["evidence"], 2000);
        for (const submissionValue of boundedArray(item["submissions"], 500)) {
            const submission = object(submissionValue, "COCKPIT_PROJECTION_INVALID");
            identifier(submission["id"]);
            boundedHierarchyText(submission["summary"], 64 * 1024);
            for (const field of ["artifactRefs", "checkRefs", "evidenceRefs", "risks"]) {
                for (const entry of boundedArray(submission[field], 2000))
                    boundedHierarchyText(entry, 4096);
            }
            boundedString(submission["submittedAt"], 64, "COCKPIT_PROJECTION_INVALID");
        }
        validateHierarchyResolution(item["resolutionProposal"]);
        validateHierarchyResolution(item["latestResolution"]);
    }
}
/** Allow empty hierarchy text while rejecting NULs and content beyond the field limit. */
function boundedHierarchyText(value, max) {
    if (typeof value !== "string" ||
        value.length > max ||
        value.includes("\0")) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    return value;
}
/** Accept an unassigned actor or a bounded actor-kind and identifier pair. */
function validateHierarchyActor(value) {
    if (value === null)
        return;
    const actor = object(value, "COCKPIT_PROJECTION_INVALID");
    boundedString(actor["kind"], 128, "COCKPIT_PROJECTION_INVALID");
    identifier(actor["id"]);
}
/** Require a whole-number percentage between zero and one hundred. */
function percentage(value) {
    const number = nonNegativeInteger(value);
    if (number > 100)
        throw new Error("COCKPIT_PROJECTION_INVALID");
    return number;
}
/** Check an optional Task contract, including artifact policy, preview budget, and bounded deliberation parameters. */
function validateExecutionContract(value) {
    if (value === null)
        return;
    const contract = object(value, "COCKPIT_PROJECTION_INVALID");
    if (!["work", "publishPreview", "verifyPreview"].includes(String(contract["action"]))) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (contract["artifactPolicy"] !== undefined &&
        !["evidenceOnly", "workspaceChanges", "projectOutput"].includes(String(contract["artifactPolicy"]))) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (contract["previewOperationBudget"] !== undefined) {
        positiveInteger(contract["previewOperationBudget"], "COCKPIT_PROJECTION_INVALID");
    }
    for (const field of ["acceptanceCriteria", "evidenceRequirements"]) {
        for (const entry of boundedArray(contract[field], 1000))
            boundedString(entry, 16384, "COCKPIT_PROJECTION_INVALID");
    }
    boundedString(contract["stopCondition"], 16384, "COCKPIT_PROJECTION_INVALID");
    if (contract["deliberation"] !== undefined) {
        const deliberation = object(contract["deliberation"], "COCKPIT_PROJECTION_INVALID");
        if (deliberation["chatroom"] !== undefined) {
            const room = object(deliberation["chatroom"], "COCKPIT_PROJECTION_INVALID");
            identifier(room["roomId"]);
            if (positiveInteger(room["round"], "COCKPIT_PROJECTION_INVALID") > 1000)
                throw new Error("COCKPIT_PROJECTION_INVALID");
            boundedString(room["deadline"], 32, "COCKPIT_PROJECTION_INVALID");
            if (!Number.isFinite(Date.parse(String(room["deadline"]))))
                throw new Error("COCKPIT_PROJECTION_INVALID");
            if (room["mode"] !== undefined && !["debate", "discuss", "research"].includes(String(room["mode"])))
                throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if (deliberation["technicalCollaboration"] !== undefined &&
            typeof deliberation["technicalCollaboration"] !== "boolean") {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        identifier(deliberation["sessionId"]);
        boundedString(deliberation["topic"], 1024, "COCKPIT_PROJECTION_INVALID");
        const participants = boundedArray(deliberation["participantAgentIds"], 16);
        const room = deliberation["chatroom"] === undefined
            ? undefined
            : object(deliberation["chatroom"], "COCKPIT_PROJECTION_INVALID");
        if (participants.length < (room?.["mode"] === "research" ? 1 : 2))
            throw new Error("COCKPIT_PROJECTION_INVALID");
        for (const agentId of participants)
            identifier(agentId);
        const contributionLimit = positiveInteger(deliberation["maxContributionsPerParticipant"], "COCKPIT_PROJECTION_INVALID");
        const byteLimit = positiveInteger(deliberation["maxContributionBytes"], "COCKPIT_PROJECTION_INVALID");
        if (contributionLimit > 8 || byteLimit < 256 || byteLimit > 4096) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
    }
}
/** Check an optional resolution summary and evidence coordinates; check-version contents are validated by the wire schema. */
function validateHierarchyResolution(value) {
    if (value === null)
        return;
    const resolution = object(value, "COCKPIT_PROJECTION_INVALID");
    if (![
        "COMPLETED",
        "FIXED",
        "VERIFIED",
        "DUPLICATE",
        "WONT_DO",
        "OBSOLETE",
        "CANNOT_REPRO",
        "NOT_APPLICABLE",
        "SUPERSEDED",
        "FAILED",
    ].includes(String(resolution["code"]))) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    boundedHierarchyText(resolution["summary"], 16384);
    for (const evidenceRef of boundedArray(resolution["evidenceIds"], 1000)) {
        boundedString(evidenceRef, 2048, "COCKPIT_PROJECTION_INVALID");
    }
    object(resolution["checkVersions"], "COCKPIT_PROJECTION_INVALID");
}
/** Validate phase-card lifecycle, check summaries, completion fields, and overlays without deriving completion anew. */
function validateWorkItem(value) {
    const item = object(value, "COCKPIT_PROJECTION_INVALID");
    identifier(item["id"]);
    identifier(item["phaseId"]);
    boundedString(item["title"], 1024, "COCKPIT_PROJECTION_INVALID");
    boundedString(item["ownerRole"], 256, "COCKPIT_PROJECTION_INVALID");
    if (![
        "proposed",
        "ready",
        "claimed",
        "inProgress",
        "inReview",
        "closed",
        "cancelled",
    ].includes(String(item["lifecycle"]))) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    for (const checkValue of boundedArray(item["checks"], 500)) {
        const check = object(checkValue, "COCKPIT_PROJECTION_INVALID");
        identifier(check["id"]);
        boundedString(check["name"], 512, "COCKPIT_PROJECTION_INVALID");
        if (typeof check["required"] !== "boolean") {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if (!["passed", "failed", "waived", "unsatisfied", "pending"].includes(String(check["outcome"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if (!["passed", "failed", "waived", "unsatisfied", "pending"].includes(String(check["effectiveOutcome"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if (check["waiver"] !== undefined) {
            const waiver = object(check["waiver"], "COCKPIT_PROJECTION_INVALID");
            boundedString(waiver["reason"], 2048, "COCKPIT_PROJECTION_INVALID");
            boundedString(waiver["approvedBy"], 256, "COCKPIT_PROJECTION_INVALID");
            boundedString(waiver["expiresAt"], 64, "COCKPIT_PROJECTION_INVALID");
        }
        if (check["evidenceRef"] !== undefined) {
            boundedString(check["evidenceRef"], 2048, "COCKPIT_PROJECTION_INVALID");
        }
        if (check["evidenceErased"] !== undefined &&
            typeof check["evidenceErased"] !== "boolean") {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
    }
    const completion = object(item["completion"], "COCKPIT_PROJECTION_INVALID");
    const completionStatus = String(completion["status"]);
    if (!["complete", "incomplete", "cancelled"].includes(completionStatus)) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (completionStatus === "complete" && typeof completion["viaWaiver"] !== "boolean") {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (completionStatus === "incomplete" &&
        !Number.isSafeInteger(completion["unsatisfiedRequired"])) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    for (const overlayValue of boundedArray(item["overlays"], 20)) {
        const overlay = object(overlayValue, "COCKPIT_PROJECTION_INVALID");
        if (!["waiting", "blocked", "atRisk", "stale"].includes(String(overlay["kind"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        boundedString(overlay["reason"], 1024, "COCKPIT_PROJECTION_INVALID");
        if (overlay["elapsed"] !== undefined) {
            const elapsed = object(overlay["elapsed"], "COCKPIT_PROJECTION_INVALID");
            nonNegativeInteger(elapsed["minutes"]);
            boundedString(elapsed["asOf"], 64, "COCKPIT_PROJECTION_INVALID");
        }
    }
    if (item["percentComplete"] !== undefined)
        percentage(item["percentComplete"]);
    if (item["channelId"] !== undefined)
        identifier(item["channelId"]);
}
/** Require evidence references on displayed claims and bounded reasons for dropped claims; references are not resolved here. */
function validateBrief(value) {
    const brief = object(value, "COCKPIT_PROJECTION_INVALID");
    identifier(brief["projectId"]);
    boundedString(brief["asOf"], 64, "COCKPIT_PROJECTION_INVALID");
    for (const segmentValue of boundedArray(brief["segments"], 1000)) {
        const segment = object(segmentValue, "COCKPIT_PROJECTION_INVALID");
        boundedString(segment["text"], 16384, "COCKPIT_PROJECTION_INVALID");
        if (segment["claim"] !== undefined) {
            const claim = object(segment["claim"], "COCKPIT_PROJECTION_INVALID");
            identifier(claim["id"]);
            if (!CLAIM_KINDS.includes(claim["kind"])) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
            boundedString(claim["value"], 16384, "COCKPIT_PROJECTION_INVALID");
            const evidenceRefs = boundedArray(claim["evidenceRefs"], 1000);
            if (evidenceRefs.length === 0) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
            for (const evidenceRef of evidenceRefs) {
                boundedString(evidenceRef, 2048, "COCKPIT_PROJECTION_INVALID");
            }
        }
    }
    for (const droppedValue of boundedArray(brief["dropped"], 1000)) {
        const dropped = object(droppedValue, "COCKPIT_PROJECTION_INVALID");
        if (![
            "unresolvableEvidence",
            "noEvidence",
            "unknownClaim",
            "fabricatedFact",
        ].includes(String(dropped["reason"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        boundedString(dropped["detail"], 16384, "COCKPIT_PROJECTION_INVALID");
    }
    if (typeof brief["stale"] !== "boolean") {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
}
const CLAIM_KINDS = [
    "objective",
    "phase",
    "outcomeCompleted",
    "outcomeActive",
    "blocker",
    "risk",
    "budget",
    "nextDecision",
];
/** Require command identity for pending interventions and a bounded reason for failed interventions. */
function validateIntervention(value) {
    const intervention = object(value, "COCKPIT_PROJECTION_INVALID");
    const outcome = object(intervention["outcome"], "COCKPIT_PROJECTION_INVALID");
    if (!["idle", "pending", "failed"].includes(String(outcome["status"]))) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (outcome["status"] !== "idle") {
        if (![
            "pause",
            "resume",
            "stop",
            "retry",
            "changePriority",
            "changeBudget",
            "approve",
            "reject",
            "reassign",
        ].includes(String(outcome["verb"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
    }
    if (outcome["status"] === "pending")
        identifier(outcome["idempotencyKey"]);
    if (outcome["status"] === "failed") {
        boundedString(outcome["reason"], 2048, "COCKPIT_PROJECTION_INVALID");
    }
}
/** Validate visible memory provenance and action previews, rejecting aggregate hidden-record counts that would leak excluded context. */
function validateMemoryInspector(value) {
    const inspector = object(value, "COCKPIT_PROJECTION_INVALID");
    if (inspector["technicalCollaboration"] !== undefined)
        validateTechnicalCollaboration(inspector["technicalCollaboration"]);
    identifier(inspector["projectId"]);
    identifier(inspector["turnId"]);
    if (typeof inspector["hasDeliveredTurn"] !== "boolean") {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    boundedString(inspector["completenessNotice"], 1024, "COCKPIT_PROJECTION_INVALID");
    if (Object.hasOwn(inspector, "excludedCount") || Object.hasOwn(inspector, "hiddenCount")) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    for (const collection of ["observed", "current", "delivered", "deliberation"]) {
        if (collection === "deliberation" && inspector[collection] === undefined)
            continue;
        for (const deliveredValue of boundedArray(inspector[collection], 2000)) {
            const delivered = object(deliveredValue, "COCKPIT_PROJECTION_INVALID");
            identifier(delivered["recordId"]);
            positiveInteger(delivered["version"], "COCKPIT_PROJECTION_INVALID");
            if (![
                "orchestraObserved",
                "agentRecorded",
                "humanRecorded",
            ].includes(String(delivered["origin"]))) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
            if (![
                "project",
                "requirementSet",
                "plan",
                "jira",
                "communication",
                "memoryRecord",
            ].includes(String(delivered["factKind"]))) {
                throw new Error("COCKPIT_PROJECTION_INVALID");
            }
            boundedString(delivered["title"], 2048, "COCKPIT_PROJECTION_INVALID");
            for (const field of [
                "contentHash",
                "content",
                "source",
                "governance",
                "epistemic",
                "trust",
                "classification",
                "locality",
                "freshAt",
                "inclusionReason",
            ]) {
                boundedString(delivered[field], 64 * 1024, "COCKPIT_PROJECTION_INVALID");
            }
            for (const field of ["derivation", "readers", "destinations"]) {
                for (const entry of boundedArray(delivered[field], 2000)) {
                    boundedString(entry, 2048, "COCKPIT_PROJECTION_INVALID");
                }
            }
            for (const verb of boundedArray(delivered["availableActions"], MEMORY_VERBS.length)) {
                if (!MEMORY_VERBS.includes(verb)) {
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                }
            }
            if (delivered["expiresAt"] !== undefined) {
                boundedString(delivered["expiresAt"], 64, "COCKPIT_PROJECTION_INVALID");
            }
            for (const field of ["writtenBy", "attemptId", "contextReceiptId"]) {
                if (delivered[field] !== undefined) {
                    boundedString(delivered[field], 2048, "COCKPIT_PROJECTION_INVALID");
                }
            }
            if (delivered["deliberation"] !== undefined) {
                const metadata = object(delivered["deliberation"], "COCKPIT_PROJECTION_INVALID");
                identifier(metadata["sessionId"]);
                if (!["fact", "question", "counterclaim", "evidence", "synthesis"].includes(String(metadata["kind"])))
                    throw new Error("COCKPIT_PROJECTION_INVALID");
                positiveInteger(metadata["sequence"], "COCKPIT_PROJECTION_INVALID");
                if (metadata["inReplyTo"] !== undefined) {
                    const citation = object(metadata["inReplyTo"], "COCKPIT_PROJECTION_INVALID");
                    identifier(citation["recordId"]);
                    positiveInteger(citation["version"], "COCKPIT_PROJECTION_INVALID");
                }
            }
        }
    }
    for (const exclusionValue of boundedArray(inspector["knownExclusions"], 2000)) {
        const exclusion = object(exclusionValue, "COCKPIT_PROJECTION_INVALID");
        identifier(exclusion["recordId"]);
        boundedString(exclusion["reason"], 2048, "COCKPIT_PROJECTION_INVALID");
    }
    for (const nativeValue of boundedArray(inspector["nonportableContext"], 100)) {
        const native = object(nativeValue, "COCKPIT_PROJECTION_INVALID");
        if (!["providerSession", "opaqueContinuation"].includes(String(native["kind"]))) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        boundedString(native["label"], 2048, "COCKPIT_PROJECTION_INVALID");
    }
    if (inspector["preview"] !== undefined) {
        const preview = object(inspector["preview"], "COCKPIT_PROJECTION_INVALID");
        identifier(preview["recordId"]);
        positiveInteger(preview["recordVersion"], "COCKPIT_PROJECTION_INVALID");
        if (!MEMORY_VERBS.includes(preview["verb"])) {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        for (const field of ["actionHash", "eventPosition", "policyVersion"]) {
            identifier(preview[field]);
        }
        for (const field of ["snapshotIds", "cacheKeys", "handoffIds", "nextTurnAgentIds"]) {
            for (const entry of boundedArray(preview[field], 10000)) {
                boundedString(entry, 2048, "COCKPIT_PROJECTION_INVALID");
            }
        }
        if (typeof preview["extendsBeyondViewerAuthority"] !== "boolean") {
            throw new Error("COCKPIT_PROJECTION_INVALID");
        }
    }
    if (inspector["pendingActionHash"] !== undefined) {
        identifier(inspector["pendingActionHash"]);
    }
}
/** Check bounded exchange summaries and nonnegative metrics without recomputing counts or reply timings. */
function validateTechnicalCollaboration(value) {
    const view = object(value, "COCKPIT_PROJECTION_INVALID");
    for (const key of ["total", "pending", "answered", "acknowledged", "escalated"]) {
        const count = view[key];
        if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
            throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (view["medianReplyMs"] !== null && (typeof view["medianReplyMs"] !== "number" ||
        !Number.isFinite(view["medianReplyMs"]) || view["medianReplyMs"] < 0))
        throw new Error("COCKPIT_PROJECTION_INVALID");
    for (const key of ["windowNotice", "measurementNotice", "medianReplyLabel", "exchangeCountLabel"])
        boundedString(view[key], 1024, "COCKPIT_PROJECTION_INVALID");
    for (const entry of boundedArray(view["items"], 32)) {
        const item = object(entry, "COCKPIT_PROJECTION_INVALID");
        identifier(item["id"]);
        identifier(item["sessionId"]);
        if (!["pending", "answered", "acknowledged", "escalated"].includes(String(item["status"])))
            throw new Error("COCKPIT_PROJECTION_INVALID");
        boundedString(item["statusLabel"], 128, "COCKPIT_PROJECTION_INVALID");
        for (const key of ["fromLabel", "toLabel", "taskPairLabel"])
            boundedString(item[key], 1024, "COCKPIT_PROJECTION_INVALID");
        if (item["escalationReasonLabel"] !== undefined)
            boundedString(item["escalationReasonLabel"], 128, "COCKPIT_PROJECTION_INVALID");
        boundedString(item["question"], 4096, "COCKPIT_PROJECTION_INVALID");
        if (item["answer"] !== undefined)
            boundedString(item["answer"], 4096, "COCKPIT_PROJECTION_INVALID");
        if (item["escalationReason"] !== undefined)
            boundedString(item["escalationReason"], 64, "COCKPIT_PROJECTION_INVALID");
        for (const endpoint of ["from", "to"]) {
            const target = object(item[endpoint], "COCKPIT_PROJECTION_INVALID");
            identifier(target["agentId"]);
            identifier(target["workItemId"]);
        }
    }
}
const MEMORY_VERBS = [
    "propose",
    "verify",
    "contradict",
    "supersede",
    "promote",
    "redact",
    "declassify",
    "tombstone",
    "restore",
];
/** Validate each canvas and require unique view kinds sharing project, snapshot, authorization generation, and as-of time. */
function validateCanvasProjections(value) {
    const projections = boundedArray_65(value, CANVAS_VIEW_KINDS.length).map(validateCanvasProjection);
    const kinds = new Set();
    const boundary = projections[0]?.envelope;
    for (const projection of projections) {
        if (kinds.has(projection.envelope.viewKind)) {
            throw new Error("CANVAS_PROJECTION_INVALID");
        }
        kinds.add(projection.envelope.viewKind);
        if (boundary !== undefined &&
            (projection.envelope.projectId !== boundary.projectId ||
                projection.envelope.asOf !== boundary.asOf ||
                projection.envelope.snapshotGeneration !== boundary.snapshotGeneration ||
                projection.envelope.authorizationGeneration !== boundary.authorizationGeneration)) {
            throw new Error("CANVAS_PROJECTION_INVALID");
        }
    }
    return projections;
}
/** Bound a canvas collection using the canvas-specific stable error code. */
function boundedArray_65(value, max) {
    if (!Array.isArray(value) || value.length > max) {
        throw new Error("CANVAS_PROJECTION_INVALID");
    }
    return value;
}
const CANVAS_VIEW_KINDS = [
    "vision",
    "blueprint",
    "progress",
    "factory",
    "review",
    "research",
    "briefing",
    "celebration",
];
/** Check the declarative envelope and action references, then clone it; payload hashes are format-checked, not recomputed. */
function validateCanvasProjection(value) {
    const projection = record(value);
    additiveKeys(projection, ["envelope"], ["proposal"]);
    const envelope = record(projection["envelope"]);
    additiveKeys(envelope, [
        "schemaVersion",
        "viewKind",
        "tenantId",
        "projectId",
        "authorizedViewerClass",
        "projectionName",
        "projectionVersion",
        "projectionGeneration",
        "snapshotGeneration",
        "authorizationGeneration",
        "asOf",
        "subjectIds",
        "sourceCoordinates",
        "evidenceCoordinates",
        "viewModel",
        "actions",
        "invalidationSubjects",
        "presentationHints",
        "payloadHash",
        "auditCorrelationId",
    ]);
    if (envelope["schemaVersion"] !== "canvas-envelope-v1" ||
        !CANVAS_VIEW_KINDS.includes(envelope["viewKind"])) {
        throw new Error("CANVAS_PROJECTION_INVALID");
    }
    for (const field of [
        "tenantId",
        "projectId",
        "authorizedViewerClass",
        "projectionName",
        "projectionVersion",
        "snapshotGeneration",
        "authorizationGeneration",
        "asOf",
        "payloadHash",
        "auditCorrelationId",
    ]) {
        boundedString_72(envelope[field], 2048);
    }
    if (!/^sha256:[a-f0-9]{64}$/i.test(String(envelope["payloadHash"])) ||
        Number.isNaN(Date.parse(String(envelope["asOf"])))) {
        throw new Error("CANVAS_PROJECTION_INVALID");
    }
    positiveInteger_73(envelope["projectionGeneration"]);
    boundedStrings(envelope["subjectIds"], 256, 2048, true);
    boundedStrings(envelope["sourceCoordinates"], 1024, 2048, true);
    boundedStrings(envelope["evidenceCoordinates"], 1024, 2048, false);
    boundedStrings(envelope["invalidationSubjects"], 1024, 2048, true);
    for (const hint of boundedArray_65(envelope["presentationHints"], 16)) {
        if (!["quiet", "accent", "dense", "spacious", "celebratory"].includes(String(hint))) {
            throw new Error("CANVAS_PROJECTION_INVALID");
        }
    }
    const viewKind = envelope["viewKind"];
    const referencedActionIds = validateViewModel(envelope["viewModel"], viewKind);
    const actionIds = new Set();
    for (const valueAction of boundedArray_65(envelope["actions"], 32)) {
        const action = record(valueAction);
        additiveKeys(action, [
            "actionId",
            "targetId",
            "expectedVersion",
            "sourceCoordinate",
        ]);
        if (!CANVAS_ACTION_IDS.includes(action["actionId"])) {
            throw new Error("CANVAS_PROJECTION_INVALID");
        }
        if (actionIds.has(action["actionId"])) {
            throw new Error("CANVAS_PROJECTION_INVALID");
        }
        actionIds.add(action["actionId"]);
        boundedString_72(action["targetId"], 128);
        positiveInteger_73(action["expectedVersion"]);
        boundedString_72(action["sourceCoordinate"], 2048);
    }
    if ([...referencedActionIds].some((actionId) => !actionIds.has(actionId))) {
        throw new Error("CANVAS_PROJECTION_INVALID");
    }
    if (projection["proposal"] !== undefined) {
        validateProposal(projection["proposal"]);
    }
    return structuredClone(value);
}
/** Require a non-null, non-array canvas object before reading its fields. */
function record(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("CANVAS_PROJECTION_INVALID");
    }
    return value;
}
/** Require declared keys while admitting extensions except presentation-code and handler-shaped keys at this object level. */
function additiveKeys(value, required, optional = []) {
    const known = new Set([...required, ...optional]);
    if (required.some((key) => !Object.hasOwn(value, key)) ||
        Object.keys(value).some((key) => {
            if (known.has(key))
                return false;
            const lowered = key.toLowerCase();
            return (UNSAFE_ADDITIVE_KEYS.has(lowered) || HANDLER_SHAPED_KEY.test(lowered));
        })) {
        throw new Error("CANVAS_PROJECTION_INVALID");
    }
}
const UNSAFE_ADDITIVE_KEYS = new Set([
    "class",
    "classname",
    "component",
    "componenturl",
    "dangerouslysetinnerhtml",
    "href",
    "html",
    "innerhtml",
    "markup",
    "script",
    "src",
    "style",
    "styles",
    "url",
]);
const HANDLER_SHAPED_KEY = /^on[a-z_]/u;
/** Require bounded, nonempty, NUL-free canvas text. */
function boundedString_72(value, max) {
    if (typeof value !== "string" ||
        value.length === 0 ||
        value.length > max ||
        value.includes("\0")) {
        throw new Error("CANVAS_PROJECTION_INVALID");
    }
    return value;
}
/** Require a positive safe canvas version or generation. */
function positiveInteger_73(value) {
    if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error("CANVAS_PROJECTION_INVALID");
    }
    return value;
}
/** Check collection and per-string bounds, optionally requiring at least one coordinate. */
function boundedStrings(value, maxItems, maxLength, nonEmpty) {
    const values = boundedArray_65(value, maxItems);
    if (nonEmpty && values.length === 0) {
        throw new Error("CANVAS_PROJECTION_INVALID");
    }
    for (const item of values)
        boundedString_72(item, maxLength);
}
/** Validate the selected declarative view and its bounded facts, returning action IDs for envelope cross-checking. */
function validateViewModel(value, viewKind) {
    const model = record(value);
    const referencedActionIds = new Set();
    const discriminantKeys = {
        vision: ["desiredOutcome"],
        blueprint: ["planVersionLabel"],
        progress: ["phaseLabel"],
        factory: ["activityBoundary", "connected"],
        review: ["reviewSubject"],
        research: ["researchQuestion"],
        briefing: ["headline"],
        celebration: ["outcomeLabel", "celebration"],
    };
    additiveKeys(model, ["kind", "groups", ...discriminantKeys[viewKind]]);
    if (model["kind"] !== viewKind) {
        throw new Error("CANVAS_PROJECTION_INVALID");
    }
    for (const field of discriminantKeys[viewKind]) {
        if (field === "connected") {
            if (typeof model[field] !== "boolean") {
                throw new Error("CANVAS_PROJECTION_INVALID");
            }
        }
        else if (field === "celebration") {
            validateCelebration(model[field]);
        }
        else {
            boundedString_72(model[field], 16384);
        }
    }
    let factCount = 0;
    for (const groupValue of boundedArray_65(model["groups"], 32)) {
        const group = record(groupValue);
        additiveKeys(group, ["groupId", "order", "label", "facts"]);
        boundedString_72(group["groupId"], 128);
        nonNegativeInteger_77(group["order"]);
        boundedString_72(group["label"], 1024);
        for (const factValue of boundedArray_65(group["facts"], 256)) {
            factCount += 1;
            if (factCount > 256)
                throw new Error("CANVAS_PROJECTION_INVALID");
            const fact = record(factValue);
            additiveKeys(fact, [
                "factId",
                "order",
                "label",
                "stateLabel",
                "state",
                "sourceCoordinates",
                "evidenceCoordinates",
            ], ["detail", "untrustedProvenance", "actionId"]);
            boundedString_72(fact["factId"], 128);
            nonNegativeInteger_77(fact["order"]);
            boundedString_72(fact["label"], 4096);
            boundedString_72(fact["stateLabel"], 1024);
            if (!CANVAS_FACT_STATES.includes(fact["state"])) {
                throw new Error("CANVAS_PROJECTION_INVALID");
            }
            boundedStrings(fact["sourceCoordinates"], 64, 2048, true);
            boundedStrings(fact["evidenceCoordinates"], 64, 2048, false);
            if (fact["detail"] !== undefined)
                boundedString_72(fact["detail"], 16384);
            if (fact["untrustedProvenance"] !== undefined &&
                !["tool", "web", "repository", "provider"].includes(String(fact["untrustedProvenance"]))) {
                throw new Error("CANVAS_PROJECTION_INVALID");
            }
            if (fact["actionId"] !== undefined &&
                !CANVAS_ACTION_IDS.includes(fact["actionId"])) {
                throw new Error("CANVAS_PROJECTION_INVALID");
            }
            if (fact["actionId"] !== undefined) {
                referencedActionIds.add(fact["actionId"]);
            }
        }
    }
    return referencedActionIds;
}
/** Require an asserted evidence gate plus versioned passing or waived checks and evidence; authoritative records are not reloaded here. */
function validateCelebration(value) {
    const gate = record(value);
    additiveKeys(gate, [
        "celebrationKey",
        "subjectId",
        "resolutionGeneration",
        "checkVersions",
        "evidenceVersions",
        "currentEvidenceGateSatisfied",
    ], ["integrationAcknowledgementRef"]);
    boundedString_72(gate["celebrationKey"], 256);
    boundedString_72(gate["subjectId"], 128);
    positiveInteger_73(gate["resolutionGeneration"]);
    if (gate["currentEvidenceGateSatisfied"] !== true) {
        throw new Error("CANVAS_PROJECTION_INVALID");
    }
    const checks = boundedArray_65(gate["checkVersions"], 512);
    const evidence = boundedArray_65(gate["evidenceVersions"], 2048);
    if (checks.length === 0 || evidence.length === 0) {
        throw new Error("CANVAS_PROJECTION_INVALID");
    }
    for (const checkValue of checks) {
        const check = record(checkValue);
        additiveKeys(check, ["checkId", "version", "outcome"]);
        boundedString_72(check["checkId"], 128);
        positiveInteger_73(check["version"]);
        if (!["passed", "waived"].includes(String(check["outcome"]))) {
            throw new Error("CANVAS_PROJECTION_INVALID");
        }
    }
    for (const evidenceValue of evidence) {
        const item = record(evidenceValue);
        additiveKeys(item, ["evidenceId", "version"]);
        boundedString_72(item["evidenceId"], 128);
        positiveInteger_73(item["version"]);
    }
}
/** Require a nonnegative safe integer for canvas ordering. */
function nonNegativeInteger_77(value) {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error("CANVAS_PROJECTION_INVALID");
    }
    return value;
}
const CANVAS_FACT_STATES = [
    "observed",
    "forecast",
    "waived",
    "provisional",
    "stale",
    "unknown",
    "failed",
    "passed",
];
const CANVAS_ACTION_IDS = [
    "openRequirement",
    "reviewChangeImpact",
    "openWorkItem",
    "inspectEvidence",
    "decideApproval",
    "pauseRun",
    "requestReplan",
];
/** Validate a bounded canvas placement proposal without applying it to UI state. */
function validateProposal(value) {
    const proposal = record(value);
    additiveKeys(proposal, [
        "proposalId",
        "purpose",
        "viewKind",
        "subjectId",
        "sourceCoordinate",
        "preferredOccupancy",
        "projectionGeneration",
        "introduction",
        "current",
    ]);
    boundedString_72(proposal["proposalId"], 128);
    if (!["explain", "compare", "review", "decide", "report", "celebrate"].includes(String(proposal["purpose"])) ||
        !CANVAS_VIEW_KINDS.includes(proposal["viewKind"]) ||
        !["compact", "expanded"].includes(String(proposal["preferredOccupancy"])) ||
        typeof proposal["current"] !== "boolean") {
        throw new Error("CANVAS_PROJECTION_INVALID");
    }
    boundedString_72(proposal["subjectId"], 128);
    boundedString_72(proposal["sourceCoordinate"], 2048);
    positiveInteger_73(proposal["projectionGeneration"]);
    boundedString_72(proposal["introduction"], 2048);
}
/** Check display scope labels and project/authorization identifiers without granting viewer access. */
function validateScope(value) {
    const scope = object(value, "COCKPIT_PROJECTION_INVALID");
    for (const field of [
        "organization",
        "environment",
        "projectName",
        "dataClassification",
    ]) {
        boundedString(scope[field], 256, "COCKPIT_PROJECTION_INVALID");
    }
    identifier(scope["projectId"]);
    identifier(scope["authorizationGeneration"]);
}
/** Require the route to target the advertised project and the expected project or attention destination kind. */
function validateDashboardRoute(value, projectId, expected) {
    const parsed = parseRoute(value);
    if (!parsed.ok || parsed.route.kind === "dashboard") {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (parsed.route.projectId !== projectId) {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (expected === "project" && parsed.route.kind !== "project") {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (expected === "attention" && parsed.route.kind === "project") {
        throw new Error("COCKPIT_PROJECTION_INVALID");
    }
}
const ATTENTION_CATEGORIES = [
    "approval",
    "approvalExpiring",
    "budgetHardStop",
    "emergencyStop",
    "runFailed",
    "runDegraded",
    "runRecovered",
    "policyDenied",
    "finalError",
];
/** Bound an approval action-hash token; this helper does not verify its digest format or contents. */
function approvalActionHash(value) {
    return boundedString(value, 256, "COCKPIT_PROJECTION_INVALID");
}
export { validateCockpitProjection, validateChatHistoryWindow, validateCommittedEntry, validateAttachmentReference,
  boundedArray, boundedString, object, identifier, positiveInteger, uniqueEventIds,
  validateCanvasProjection, validateCanvasProjections, validateChatrooms,
  ACTIVE_AGENT_TASK_STATES, ACTIVE_AGENT_TASK_ATTENTION, AGENT_ACTIVITY_STATUSES, CLAIM_KINDS, CANVAS_VIEW_KINDS };
