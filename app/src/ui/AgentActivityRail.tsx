/** Display the selected agent live stream, exact-attempt interruption and explicit Manager retry. Runtime status, Task state and tool outcomes retain their separate projected meanings. */
import { isModelRequestTooLarge, REQUEST_SIZE_TITLE } from "./provider-request-size.js";
import { managerSignInHint, ProviderSignInButton, requiresSignIn } from "./ProviderSignIn.js";
import { AgentExecutionControls } from "./AgentExecutionControls.js";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type UIEvent,
} from "react";
import type {
  AgentActivityEntry,
  AgentActivityProjection,
  AgentActivityStatus,
  AgentLiveStreamEntry,
} from "../core/agent-activity.js";
import type { ObservedActivityDetail } from "../core/chat-activity.js";
import { teamAgentLabel } from "../core/subagent.js";
import { agentRoleLabel } from "../core/project-team.js";
import type { ConnectionBootstrap } from "../shell/ports.js";
import { ConversationMarkdown } from "./ConversationMarkdown.js";
import { CopyTextButton } from "./CopyTextButton.js";
import {
  AgentFace,
  FactoryIcon,
  type FactoryIconName,
  runtimeModelLabel,
} from "./FactoryWorkspaceShared.js";
import { formatObservedDuration } from "./ObservedActivityCapsule.js";
import { FailedTaskRetry } from "./FailedTaskRetry.js";
import { permissionTool } from "./tool-permission-activity.js";
import { firstProviderWait, providerReset, taskLine, taskStatus, TaskTime, withProviderLabel } from "./task-execution.js";

const NativeToolPermissionPrompt = lazy(() => import("./NativeToolPermissionPrompt.js"));

const STATUS_LABELS: Record<AgentActivityStatus, string> = {
  idle: "No active Task",
  starting: "Starting runtime",
  recovering: "Recovering automatically",
  ready: "Ready to communicate",
  responding: "Preparing a response",
  assigned: "Assigned, not running",
  working: "Working on assigned Task",
  checking: "Verification is running",
  awaitingReview: "Awaiting Agent review",
  attention: "Needs attention",
  failed: "Runtime unavailable",
};

const SIZE_NOTICE = "The model request was too large to send. Your saved work is still available.";
const LIVE_EDGE_THRESHOLD_PX = 56;
const SCROLL_KEYS = new Set([
  "ArrowDown",
  "ArrowUp",
  "End",
  "Home",
  "PageDown",
  "PageUp",
  " ",
]);

/** UI-120/151/152/153/159/162: primary selected-agent live output workspace. */
export function AgentActivityRail({
  projection,
  loadingHistory = false,
  selectedAgentId,
  onInterrupt,
  onChangeAgent,
  bootstrap,
  projectId,
  projectRevision,
  projectSuspended = false,
  projectControlsUnavailable = false,
}: {
  readonly projection: AgentActivityProjection;
  readonly loadingHistory?: boolean;
  readonly selectedAgentId?: string;
  readonly onInterrupt?: (
    agentId: string,
    agentAttemptId: string,
    expectedVersion: 1,
  ) => Promise<boolean>;
  readonly onChangeAgent?: (agentId: string) => void;
  readonly bootstrap?: ConnectionBootstrap;
  readonly projectId?: string;
  readonly projectRevision?: number;
  readonly projectSuspended?: boolean;
  readonly projectControlsUnavailable?: boolean;
}) {
  const entry =
    projection.agents.find(({ agent }) => agent.id === selectedAgentId) ??
    projection.agents.find(({ responsibility }) => responsibility === "manager") ??
    projection.agents[0];
  const [interruptingAttemptId, setInterruptingAttemptId] = useState<string>();
  const [interruptFailure, setInterruptFailure] = useState(false);
  const [retryingManager, setRetryingManager] = useState(false);
  const [managerRetryResult, setManagerRetryResult] = useState<{
    kind: "signIn" | "failure" | "status"; message: string;
  }>();
  const retryRequest = useRef<{ projectId: string; instanceId: string } | undefined>(undefined);
  const retryScope = useRef({ projectId, instanceId: bootstrap?.instanceId });
  retryScope.current = { projectId, instanceId: bootstrap?.instanceId };
  useEffect(() => {
    retryRequest.current = undefined;
    setRetryingManager(false);
    setManagerRetryResult(undefined);
  }, [projectId, bootstrap?.instanceId]);
  useEffect(() => () => { retryRequest.current = undefined; }, []);
  // A sign-in result belongs to the current warning. Drop it when the session recovers.
  useEffect(() => {
    if (entry?.responsibility === "manager" && entry.status !== "failed") {
      setManagerRetryResult(previous => previous?.kind === "signIn" ? undefined : previous);
    }
  }, [entry?.responsibility, entry?.status]);
  /** Use the supplied control callback or typed HTTP client to interrupt the exact observed attempt, returning whether the command was accepted. */
  const interrupt = useCallback(

    async (agentId: string, agentAttemptId: string, version: 1) => {
      if (onInterrupt !== undefined) {
        return onInterrupt(agentId, agentAttemptId, version);
      }
      if (bootstrap === undefined || projectId === undefined) {
        return false;
      }
      try {
        const { interruptAgentAttempt } = await import(
          "../client/agent-attempt-control.js"
        );
        await interruptAgentAttempt(
          bootstrap,
          projectId,
          agentId,
          agentAttemptId,
          version,
        );
        return true;
      } catch {
        setInterruptFailure(true);
        return false;
      }
    },
    [bootstrap, onInterrupt, projectId],
  );
  /** Send one explicit retry per project/service instance and discard late results after that scope changes. */
  const retryManager = useCallback(async () => {
    if (
      bootstrap === undefined ||
      projectId === undefined ||
      retryRequest.current !== undefined
    ) return;
    const request = { projectId, instanceId: bootstrap.instanceId };
    retryRequest.current = request;
    /** Fence retry feedback to the request object and the still-selected project and service instance. */
    const isCurrent = () => retryRequest.current === request &&
      retryScope.current.projectId === projectId && retryScope.current.instanceId === request.instanceId;
    setRetryingManager(true);
    setManagerRetryResult(undefined);
    try {
      const { ProjectRegistryClient } = await import(
        "../client/project-registry.js"
      );
      const result = await new ProjectRegistryClient(bootstrap).retryManager(projectId);
      if (!isCurrent()) return;
      if (result.status === "failed" && requiresSignIn(result.reasonCode)) {
        setManagerRetryResult({ kind: "signIn", message: "Sign-in is still required. Check the account under Settings → Agents." });
      } else if (result.status === "failed") {
        setManagerRetryResult({ kind: "failure", message: isModelRequestTooLarge(result.reasonCode) ? SIZE_NOTICE
          : `Agent retry failed${result.reasonCode === undefined ? "." : `: ${result.reasonCode}`}${result.diagnosticId === undefined ? "" : ` · Diagnostic: ${result.diagnosticId}`}` });
      } else {
        setManagerRetryResult({ kind: "status", message: result.status === "completed" ? "Agent retry finished."
          : result.status === "nothingToRetry" ? "No failed Agent turns remain to retry."
            : "Retry request finished. Check the Agent's activity for its result." });
      }
    } catch {
      if (!isCurrent()) return;
      setManagerRetryResult({ kind: "failure", message: "The retry result could not be confirmed. Check the Agent's activity before trying again." });
    } finally {
      if (isCurrent()) {
        retryRequest.current = undefined;
        setRetryingManager(false);
      }
    }
  }, [bootstrap, projectId]);

  useEffect(() => {
    if (
      interruptingAttemptId !== undefined &&
      entry?.control?.agentAttemptId !== interruptingAttemptId
    ) {
      setInterruptingAttemptId(undefined);
    }
  }, [entry?.control?.agentAttemptId, interruptingAttemptId]);

  if (entry === undefined) {
    return (
      <section className="agent-activity-rail agent-activity-rail--primary" aria-labelledby="agent-activity-title">
        <header className="agent-activity-rail__header">
          <span className="agent-activity-rail__eyebrow sr-only">Live agent output</span>
          <div className="agent-activity-rail__header-inner">
            <div className="agent-activity-rail__identity agent-activity-rail__identity--empty">
              <div className="agent-activity-rail__identity-copy">
                <h2 id="agent-activity-title">No agent selected</h2>
                <span>The roster is empty.</span>
              </div>
            </div>
            <span className="agent-activity-rail__signal" aria-hidden="true">
              <FactoryIcon name="activity" size={20} />
            </span>
          </div>
        </header>
      </section>
    );
  }

  const waiting = entry.tasks.some(permissionTool);
  // A profile can own several Tasks. The Stop button belongs to the observed attempt only.
  const controlWaiting = waiting && entry.tasks.some(task => permissionTool(task) &&
    (entry.control?.workItemId === task.id || entry.control?.agentAttemptId === task.control?.agentAttemptId));
  const limited = !projectSuspended && !waiting && entry.tasks.length > 0 && entry.tasks.every(task => task.signInRequired || task.usageLimit || providerReset(task))
    ? entry.tasks.find(task => task.signInRequired) ?? entry.tasks.find(task => task.usageLimit) ?? firstProviderWait(entry.tasks) : undefined;
  const signIn = entry.status === "failed" && requiresSignIn(entry.reasonCode);
  const tooLarge = (entry.status === "failed" || entry.status === "attention") && isModelRequestTooLarge(entry.reasonCode);
  const receiptRecovery = entry.status === "failed" && isReceiptRecoveryReason(entry.reasonCode);
  const status = projectSuspended ? "Paused" : waiting ? "Waiting for approval" : limited ? taskStatus(withProviderLabel(limited, entry.agent))
    : signIn ? "Sign-in required" : tooLarge ? REQUEST_SIZE_TITLE : receiptRecovery ? "Recovery needed"
    : entry.status === "recovering" ? activityStatusLabel(entry) : observedLabel(entry.observed) ?? activityStatusLabel(entry);
  const model = runtimeModelLabel(entry.agent.configuredModel);
  const runtime =
    entry.agent.runtimeKind === "muse-code-cli"
      ? "Muse Code"
      : entry.agent.runtimeKind === "codex-cli"
      ? "Codex"
      : entry.agent.runtimeKind === "claude-code-cli"
        ? "Claude"
        : entry.agent.runtimeKind === "github-copilot-cli"
          ? "GitHub Copilot"
          : entry.agent.runtimeKind === "openrouter-api"
            ? "OpenRouter"
          : entry.agent.runtimeKind === "nvidia-kimi-api"
            ? "NVIDIA Kimi"
          : entry.agent.runtimeKind === "ollama-local"
            ? "Ollama"
            : undefined;
  const runtimeIdentity = [runtime, model].filter(Boolean).join(" · ");
  const identityDetail = [
    agentRoleLabel(entry.agent.role),
    runtimeIdentity || entry.responsibility,
  ].filter(Boolean).join(" · ");
  const animated = !projectSuspended && !waiting && !limited && ["recovering", "starting", "responding", "working", "checking"].includes(
    entry.status,
  );
  const projectedStream: readonly AgentLiveStreamEntry[] =
    entry.liveStream ??
    entry.narrative.map((note) => ({
      streamId: note.narrativeId,
      committedAt: note.committedAt,
      kind: "workNote" as const,
      body: note.body,
      source: note.source,
        ...(note.workItemId === undefined ? {} : { workItemId: note.workItemId }),
      }));
  const statusClassName = `agent-activity-card__status agent-activity-card--${projectSuspended || limited ? "quiet" : waiting ? "attention" : statusTone(entry.status)}${animated ? " is-running" : ""}`;

  return (
    <section className="agent-activity-rail agent-activity-rail--primary" aria-labelledby="agent-activity-title">
      <header className="agent-activity-rail__header">
        <span className="agent-activity-rail__eyebrow sr-only">Live agent output</span>
        <div className="agent-activity-rail__header-inner">
          <div className="agent-activity-rail__identity">
            <AgentFace agent={entry.agent} size="small" />
            <div className="agent-activity-rail__identity-copy">
              <h2 id="agent-activity-title">{entry.agent.name}</h2>
              <span>{identityDetail}</span>
            </div>
          </div>
          <p
            className={`${statusClassName} agent-activity-rail__status`}
            role="status"
          >
            <span
              className={
                animated
                  ? "agent-activity-card__pulse is-active"
                  : "agent-activity-card__pulse"
              }
              aria-hidden="true"
            />
            <strong key={status} className="agent-activity-card__status-copy">
              {status}
            </strong>
            {!projectSuspended && !waiting && !limited && entry.observed?.elapsedMs !== undefined && (
              <span>{formatObservedDuration(entry.observed.elapsedMs)}</span>
            )}
          </p>
          {!projectSuspended && bootstrap !== undefined && projectId !== undefined && <AgentExecutionControls
            key={`${projectId}:${entry.agent.id}`} bootstrap={bootstrap} projectId={projectId} agentId={entry.agent.id}
            name={entry.agent.name} profile={entry.responsibility === "consultant"} />}
          <span
            className={
              animated
                ? "agent-activity-rail__signal is-active"
                : "agent-activity-rail__signal"
            }
            aria-hidden="true"
          >
            <FactoryIcon name="activity" size={20} />
          </span>
        </div>
      </header>

      {!projectSuspended && entry.responsibility === "manager" && !signIn &&
        (retryingManager || managerRetryResult && managerRetryResult.kind !== "signIn") && (
        <div className="agent-activity-rail__recovery" role={managerRetryResult?.kind === "failure" ? "alert" : "status"} aria-live="polite" aria-busy={retryingManager}>
          <span>
            <strong>{retryingManager ? "Retrying Agent…" : managerRetryResult?.message}</strong>
            {retryingManager && <small>{receiptRecovery ? "Checking the previous tool result…"
              : entry.status === "failed" || entry.status === "starting" ? "Connecting to the Agent runtime…"
              : entry.status === "ready" || entry.status === "idle" ? "Waiting for the retry to finish…"
                : observedLabel(entry.observed) ?? activityStatusLabel(entry)}</small>}
          </span>
          {retryingManager && <progress aria-label="Agent retry in progress" />}
        </div>
      )}

      {limited && <div className="agent-activity-rail__recovery">
        <span>{taskLine(limited)} <TaskTime task={limited} className="work-execution__age" /></span>
        {limited.signInRequired && <ProviderSignInButton agentId={entry.agent.id} />}
      </div>}
      {!projectSuspended && !limited && signIn && <div className="agent-activity-rail__recovery" role="alert">
        <span>{entry.responsibility !== "manager" ? `Sign in under Settings → Agents to continue with ${entry.agent.name}.`
          : retryingManager ? "Checking the Manager’s connection…"
          : managerRetryResult && managerRetryResult.kind !== "status" ? managerRetryResult.message : managerSignInHint(entry.agent)}</span>
        <span className="agent-activity-rail__recovery-actions">
          <ProviderSignInButton agentId={entry.agent.id} />
          {entry.responsibility === "manager" && bootstrap && projectId &&
            <button type="button" disabled={retryingManager} onClick={() => void retryManager()}>{retryingManager ? "Retrying…" : "Retry now"}</button>}
        </span>
      </div>}
      {!projectSuspended && !limited && !signIn && (tooLarge
        ? !waiting && !entry.tasks.some(task => task.requestTooLarge && task.retry)
        : entry.status === "failed" && (receiptRecovery || onChangeAgent !== undefined)) && (
        <div className="agent-activity-rail__recovery" role="alert">
          <span>
            <strong><span aria-hidden="true">!</span> {tooLarge ? REQUEST_SIZE_TITLE : receiptRecovery ? "Recovery needed" : "Runtime unavailable"}</strong>
            {!tooLarge && entry.reasonCode !== undefined && <code>{entry.reasonCode}</code>}
            <small>
              {tooLarge ? "Your saved work is still available."
                : receiptRecovery ? `The last tool call’s result could not be confirmed. It needs to be checked before the ${entry.responsibility === "manager" ? "Agent" : "subagent"} can continue.`
                : entry.reasonCode?.startsWith("PERSISTENT_BACKEND_ACP_RUNTIME_MUSE_SANDBOX_")
                  ? "Muse Code cannot start its shell sandbox. Run muse sandbox windows setup, then retry. If Muse still cannot run commands, repair or update Muse, or choose another subagent profile. Your saved work is preserved."
                  : `Change the ${entry.responsibility === "manager" ? "Agent" : "subagent profile"} or its runtime to continue.`}
            </small>
          </span>
          <span className="agent-activity-rail__recovery-actions">
            {entry.responsibility === "manager" &&
              bootstrap !== undefined &&
              projectId !== undefined && (
                <button
                  type="button"
                  disabled={retryingManager}
                  onClick={() => void retryManager()}
                >
                  {retryingManager ? "Retrying Agent…" : "Retry Agent"}
                </button>
              )}
            {!tooLarge && !receiptRecovery && onChangeAgent !== undefined && <button
              type="button"
              onClick={() => onChangeAgent(entry.agent.id)}
            >
              Change {entry.responsibility === "manager" ? "Agent" : "subagent profile"}
            </button>}
          </span>
        </div>
      )}

      {entry.tasks.map(task => task.retry === undefined || signIn || task.signInRequired || task.usageLimit || providerReset(task) ? null : (
        <FailedTaskRetry key={task.id} task={task} capability={task.retry} profileId={entry.agent.id}
          bootstrap={bootstrap} projectId={projectId} projectRevision={projectRevision}
          unavailable={projectSuspended || projectControlsUnavailable} />
      ))}

      {loadingHistory && <p role="status">Loading activity history…</p>}
      {(!loadingHistory || projectedStream.length > 0) && <AgentLiveOutputStream
        key={JSON.stringify([projectId, entry.agent.id])}
        agentName={entry.agent.name}
        animated={animated}
        projectSuspended={projectSuspended}
        liveStream={projectedStream}
        selectedAgentId={entry.agent.id}
      />}

      {!projectSuspended && !projectControlsUnavailable && bootstrap && projectId &&
        projection.agents.some(owner => owner.tasks.some(task => task.execution === "running")) && (
        <Suspense fallback={null}>
          <NativeToolPermissionPrompt key={JSON.stringify([bootstrap.instanceId, projectId, entry.agent.id])}
            activityOwner={entry} bootstrap={bootstrap} projectId={projectId} agents={[entry.agent]} tasks={entry.tasks} />
        </Suspense>
      )}

      {!projectSuspended && entry.control !== undefined && (
        <div className="agent-activity-rail__turn-control" role="status">
          <span>
            <strong>
              {interruptingAttemptId === entry.control.agentAttemptId
                ? "Stopping current turn..."
                : controlWaiting ? `${entry.agent.name} is waiting for approval`
                : waiting ? "Another turn is running"
                : `${entry.agent.name} is working`}
            </strong>
            <small>
              {interruptFailure
                ? "The turn may already have finished. Try again from the latest activity."
                : "Stopping keeps the subagent available and leaves recovery to the Agent."}
            </small>
          </span>
          <button
            type="button"
            className="agent-activity-rail__stop"
            aria-label={`Stop ${entry.agent.name}'s current turn`}
            disabled={
              (onInterrupt === undefined && bootstrap === undefined) ||
              interruptingAttemptId === entry.control.agentAttemptId
            }
            onClick={() => {
              const control = entry.control;
              if (control === undefined) return;
              setInterruptFailure(false);
              setInterruptingAttemptId(control.agentAttemptId);
              // The exact subagent owns the attempt; older projections named only the profile.
              void interrupt(
                control.agentId ?? entry.agent.id,
                control.agentAttemptId,
                control.version,
              ).then((accepted) => {
                if (!accepted) setInterruptingAttemptId(undefined);
              }).catch(() => {
                setInterruptFailure(true);
                setInterruptingAttemptId(undefined);
              });
            }}
          >
            <span aria-hidden="true" />
          </button>
        </div>
      )}

      {(entry.liveStreamTruncated ?? entry.narrativeTruncated) && (
        <footer className="agent-activity-rail__footer">
          <strong>Showing the latest live output</strong>
        </footer>
      )}
    </section>
  );
}

/** Replace only the reserved envelope from older runtime versions. Historical output never drives controls. */
function legacySizeFailure(item: AgentLiveStreamEntry): boolean {
  if (item.source !== "runtime" || item.kind === "toolActivity" ||
      (item.status !== "failed" && !(item.kind === "publicCommentary" && item.body.startsWith("Runtime error:")))) return false;
  const match = /^(?:Runtime error:\s*)?(?:Internal error:\s*)?Provider request failed with HTTP 413:\s*(\{.*\})\s*$/su.exec(item.body);
  if (!match) return false;
  try {
    return JSON.parse(match[1]!)?.error?.code === "ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE";
  } catch {
    return false;
  }
}

/** Render service-ordered output and tool groups while allowing the reader to leave and return to the live edge. */
function AgentLiveOutputStream({
  agentName,
  animated,
  liveStream,
  selectedAgentId,
  projectSuspended,
}: {
  readonly agentName: string;
  readonly animated: boolean;
  readonly liveStream: readonly AgentLiveStreamEntry[];
  readonly selectedAgentId: string;
  readonly projectSuspended: boolean;
}) {
  const streamRef = useRef<HTMLOListElement>(null);
  const followingLatestRef = useRef(true);
  const programmaticFollowRef = useRef(false);
  const previousAgentIdRef = useRef<string | undefined>(undefined);
  const previousStreamRevisionRef = useRef<string | undefined>(undefined);
  const [followingLatest, setFollowingLatest] = useState(true);
  const streamTail = liveStream.at(-1);
  const streamRevision = [
    selectedAgentId,
    liveStream.length,
    streamTail?.streamId ?? "empty",
    streamTail?.status ?? "committed",
    streamTail?.body ?? "",
  ].join(":");
  const waitingForVisibleOutput =
    animated && !liveStream.some(({ kind }) => kind === "assistantVisible");
  // ADR-297: a profile's stream combines its subagents, so each entry names its exact author.
  const authors = liveStream.map(({ agentId }) =>
    agentId === undefined ? undefined : teamAgentLabel([{ id: selectedAgentId, name: agentName }], agentId));

  /** Keep the synchronous scroll guard and rendered jump-button state aligned. */
  const updateFollowingLatest = useCallback((following: boolean) => {
    followingLatestRef.current = following;
    setFollowingLatest(following);
  }, []);

  /** Move to the stream tail, distinguishing programmatic smooth scrolling from a reader leaving the live edge. */
  const followLatest = useCallback(
    (behavior: ScrollBehavior) => {
      const stream = streamRef.current;
      if (stream === null) return;
      programmaticFollowRef.current = behavior === "smooth";
      updateFollowingLatest(true);
      if (typeof stream.scrollTo === "function") {
        stream.scrollTo({ top: stream.scrollHeight, behavior });
      } else {
        stream.scrollTop = stream.scrollHeight;
      }
      if (behavior !== "smooth") programmaticFollowRef.current = false;
    },
    [updateFollowingLatest],
  );

  useEffect(() => {
    const stream = streamRef.current;
    if (stream === null) return;

    /** Release the smooth-scroll guard and measure the final viewport when scrolling ends. */
    const finishProgrammaticFollow = () => {
      programmaticFollowRef.current = false;
      updateFollowingLatest(isAtLiveEdge(stream));
    };
    stream.addEventListener("scrollend", finishProgrammaticFollow);

    return () =>
      stream.removeEventListener("scrollend", finishProgrammaticFollow);
  }, [selectedAgentId, updateFollowingLatest]);

  useLayoutEffect(() => {
    const agentChanged = previousAgentIdRef.current !== selectedAgentId;
    const streamChanged = previousStreamRevisionRef.current !== streamRevision;
    previousAgentIdRef.current = selectedAgentId;
    previousStreamRevisionRef.current = streamRevision;
    if (agentChanged) {
      followLatest("auto");
      return;
    }
    if (!streamChanged || !followingLatestRef.current) return;
    followLatest(prefersReducedMotion() ? "auto" : "smooth");
  }, [followLatest, selectedAgentId, streamRevision]);

  /** Resume following at the live edge and stop following on reader-driven movement away from it. */
  const handleStreamScroll = (event: UIEvent<HTMLOListElement>) => {
    const atLiveEdge = isAtLiveEdge(event.currentTarget);
    if (atLiveEdge) {
      programmaticFollowRef.current = false;
      updateFollowingLatest(true);
    } else if (!programmaticFollowRef.current) {
      updateFollowingLatest(false);
    }
  };

  /** Allow pointer, touch, wheel or keyboard intent to override automatic following. */
  const stopProgrammaticFollow = () => {
    programmaticFollowRef.current = false;
  };

  /** Treat navigation keys as reader control without consuming the browser key event. */
  const handleStreamKeyDown = (event: KeyboardEvent<HTMLOListElement>) => {
    if (SCROLL_KEYS.has(event.key)) stopProgrammaticFollow();
  };

  return (
    <div className="agent-work-narrative__stream-shell">
      <ol
        ref={streamRef}
        className="agent-work-narrative__stream"
        aria-label={`${agentName} live output stream`}
        aria-live="polite"
        aria-relevant="additions text"
        onKeyDown={handleStreamKeyDown}
        onPointerDown={stopProgrammaticFollow}
        onScroll={handleStreamScroll}
        onTouchStart={stopProgrammaticFollow}
        onWheel={stopProgrammaticFollow}
        tabIndex={0}
      >
        {liveStream.map((item, index) => {
          // Membership and size are supplied and validated by the service contract.
          if (item.toolGroupId !== undefined && item.toolGroup === undefined) return null;
          const groupEntries = item.toolGroup === undefined
            ? undefined
            : liveStream.slice(index, index + item.toolGroup.toolCount);
          const live = !projectSuspended && (item.toolGroup === undefined
            ? item.provisional === true && item.status === "working"
            : item.toolGroup.runningCount > 0);
          const author = authors[index];
          const oversized = legacySizeFailure(item);
          const body = oversized ? SIZE_NOTICE : item.body;
          // Messages always name their author; tool calls only where the author changes.
          const showAuthor = item.kind !== "toolActivity" || (author !== undefined && author !== authors[index - 1]);
          // The entry kind and an ordinary live or finished state stay available to screen readers only.
          const exceptionalSource = item.kind !== "toolActivity" && item.source === "runtime" &&
            (item.status === "failed" || (item.status === "working" && projectSuspended));
          return (
            <li
              key={item.streamId}
              className={
                live
                  ? "agent-work-narrative__stream-entry is-live"
                  : "agent-work-narrative__stream-entry"
              }
            >
              <article
                className={`agent-work-narrative__note agent-work-narrative__note--${item.kind}`}
              >
                <header className={showAuthor ? undefined : "sr-only"}>
                  {showAuthor && (
                    <span className="agent-work-narrative__entry-author">
                      {author ?? agentName}
                    </span>
                  )}
                  <span className="sr-only">{streamKindLabel(item.kind)}</span>
                  <span
                    key={`${item.streamId}:${item.source}:${item.status ?? "committed"}`}
                    className={exceptionalSource ? "agent-work-narrative__entry-source" : "sr-only"}
                    data-turn-status={exceptionalSource ? item.status : undefined}
                  >
                    {item.source === "projectChat"
                      ? "Project Chat"
                      : item.kind === "toolActivity"
                        ? item.toolGroup === undefined ? `Tool ${toolOutcomeLabel(item.status, projectSuspended).toLowerCase()}` : "Grouped tool calls"
                      : item.source === "runtime"
                        ? item.status === "working"
                          ? projectSuspended ? "Paused" : "Live"
                          : item.status === "failed"
                            ? oversized ? REQUEST_SIZE_TITLE : "Failed turn"
                            : "Turn finished"
                        : item.workItemId ?? "Task chat"}
                  </span>
                  <time dateTime={item.committedAt}>
                    {formatNarrativeInstant(item.committedAt)}
                  </time>
                </header>
                {item.kind === "toolActivity" ? (
                  <ToolActivityDetails item={item} groupEntries={groupEntries} projectSuspended={projectSuspended} />
                ) : item.kind === "assistantVisible" ? (
                  <div className="agent-work-narrative__visible-output">
                    {item.truncated === true && (
                      <p className="agent-work-narrative__visible-truncated">
                        Earlier visible output was omitted from this bounded view.
                      </p>
                    )}
                    <pre>
                      {body}
                      {live && (
                        <span
                          className="agent-work-narrative__cursor"
                          aria-hidden="true"
                        />
                      )}
                    </pre>
                    <CopyTextButton text={body} />
                  </div>
                ) : (
                  <ConversationMarkdown source={body} />
                )}
              </article>
            </li>
          );
        })}
        {liveStream.length > 0 && waitingForVisibleOutput && (
          <li className="agent-work-narrative__stream-entry is-live">
            <article className="agent-work-narrative__note agent-work-narrative__note--assistantVisible">
              <header>
                <span className="agent-work-narrative__entry-author">{agentName}</span>
                <span className="agent-work-narrative__entry-source">
                  Waiting for first visible output
                </span>
              </header>
              <div className="agent-work-narrative__visible-waiting" role="status">
                <span>The assistant-visible response has not started yet.</span>
                <span className="agent-work-narrative__waiting" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
              </div>
            </article>
          </li>
        )}
        {liveStream.length === 0 && (
          <li className="agent-work-narrative__stream-entry agent-work-narrative__empty">
            <strong>{projectSuspended ? "No recorded output" : "Waiting for the agent's first output"}</strong>
            <span>
              Live commentary, tool progress, committed output, and the final
              response will appear here as the agent works.
            </span>
            {waitingForVisibleOutput && (
              <span>The assistant-visible response has not started yet.</span>
            )}
            {animated && (
              <span className="agent-work-narrative__waiting" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
            )}
          </li>
        )}
      </ol>
      {!followingLatest && liveStream.length > 0 && (
        <button
          type="button"
          className="agent-work-narrative__jump-latest"
          aria-label={`Jump to latest ${agentName} output`}
          onClick={() =>
            followLatest(prefersReducedMotion() ? "auto" : "smooth")
          }
        >
          <span aria-hidden="true">↓</span>
          Jump to latest
        </button>
      )}
    </div>
  );
}

/** Use a small pixel tolerance to recognize a viewport following the latest output. */
function isAtLiveEdge(stream: HTMLElement): boolean {
  return (
    stream.scrollHeight - stream.clientHeight - stream.scrollTop <=
    LIVE_EDGE_THRESHOLD_PX
  );
}

/** Respect the platform motion preference when choosing automatic scroll behavior. */
function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Label the projected entry kind without interpreting its body as a lifecycle signal. */
function streamKindLabel(
  kind: NonNullable<AgentActivityEntry["liveStream"]>[number]["kind"],
): string {
  if (kind === "modelOutput") return "Model output";
  if (kind === "workNote") return "Work note";
  if (kind === "assistantVisible") return "Visible output";
  if (kind === "publicCommentary") return "Live commentary";
  if (kind === "runtimeStatus") return "Runtime connection";
  return "Tool activity";
}

/** Render an observed tool outcome, using paused wording for unfinished activity in a suspended project. */
function toolOutcomeLabel(
  status: AgentLiveStreamEntry["status"],
  projectSuspended = false,
): string {
  return status === "succeeded"
    ? "Succeeded"
    : status === "failed"
      ? "Failed"
      : projectSuspended ? "Paused" : "Running";
}

/** Icon decoration only: the label, lifecycle, order and operation remain service-authored. */
function toolIcon(item: AgentLiveStreamEntry): FactoryIconName {
  if (item.toolDisplayName === "Browser" || item.toolDisplayName?.startsWith("Playwright · ")) return "globe";
  if (item.toolDisplayName === "Memory MCP") return "memory";
  if (item.toolDisplayName === "MCP tool" || item.toolDisplayName?.startsWith("Orchestra · ")) return "activity";
  if (item.toolDisplayName === "Code Inspection" || item.toolDisplayName === "Code Analysis"
    || item.toolDisplayName?.startsWith("Serena · ") || item.toolDisplayName?.startsWith("Semgrep · ")) return "code";
  switch (item.toolCategory) {
    case "read": return "file";
    case "edit": return "pencil";
    case "execute": return "code";
    case "search": return "search";
    case "fetch": return "globe";
    default: return "activity";
  }
}

const GENERIC_MCP_DISPLAY_NAMES = new Set([
  "Browser", "Memory MCP", "Code Inspection", "Code Analysis", "MCP tool",
]);

/** What each code for refused arguments says of the argument it names (DIAGNOSTICS.md). */
const ARGUMENT_PROBLEMS: Readonly<Record<string, string>> = {
  TOOL_ARGUMENT_MISSING: "is missing",
  TOOL_ARGUMENT_WRONG_TYPE: "has the wrong type",
  TOOL_ARGUMENT_NOT_ALLOWED: "is not one of the allowed values",
  TOOL_ARGUMENT_TOO_BIG: "is too long or has too many items",
  TOOL_ARGUMENT_TOO_SMALL: "is too short or has too few items",
  TOOL_ARGUMENT_BAD_FORMAT: "is not in the form the tool takes",
  TOOL_ARGUMENT_UNKNOWN_FIELD: "has a field the tool does not take",
  TOOL_ARGUMENTS_INVALID: "is not valid",
};

/** A failed call in words: the argument its tool refused and why, or the reason code its runtime gave. */
function toolFailureNote(failure: AgentLiveStreamEntry["toolFailure"]): string {
  if (failure === undefined) return "The tool failed.";
  switch (failure.reasonCode) {
    case "ACP_RUNTIME_WORKSPACE_OUTSIDE_SCOPE":
      return "Orchestra refused access outside the assigned workspace.";
    case "ACP_RUNTIME_WORKSPACE_READ_ONLY":
      return "This session has read-only workspace access.";
    case "ACP_PERMISSION_ROLE_POLICY":
      return "This tool is unavailable for the agent’s role.";
    case "ACP_PERMISSION_WORKSPACE_CHECK_FAILED":
      return "Orchestra couldn’t verify the tool’s workspace access.";
    case "ACP_PERMISSION_FILESYSTEM_DENIED":
      return "The filesystem denied access during the permission check.";
    case "ACP_PERMISSION_HEADLESS_POLICY":
      return "This runtime’s permission policy didn’t allow the call.";
    case "ACP_PERMISSION_COMMAND_UNAVAILABLE":
    case "ACP_PERMISSION_PREVIEW_UNAVAILABLE":
      return "The runtime didn’t provide a reviewable one-time permission request.";
    case "ACP_PERMISSION_QUEUE_FULL":
      return "Too many permission requests from this agent are awaiting a decision.";
    case "ACP_PERMISSION_REQUEST_CANCELLED":
      return "The permission request stopped before a decision.";
    case "ACP_PERMISSION_SOURCE_UNKNOWN":
      return "The runtime reported a permission refusal without identifying its source.";
    case "ACP_PERMISSION_HUMAN_DENIED":
      return "You denied this command.";
    case "ACP_PERMISSION_EXPIRED":
      return "The tool’s permission request expired.";
    case "ACP_PERMISSION_TURN_DEADLINE":
      return "The permission request expired before the turn’s deadline.";
  }
  const problem = ARGUMENT_PROBLEMS[failure.reasonCode];
  if (problem === undefined) {
    if (failure.reasonCode === "TOOL_NOT_FOUND" || failure.reasonCode === "TOOL_DISABLED") return "The tool is not available to this agent.";
    return `The tool failed (${failure.reasonCode}).`;
  }
  const more = failure.issues === undefined || failure.issues < 2 ? "" : `, and ${failure.issues - 1} more ${failure.issues === 2 ? "problem" : "problems"}`;
  return `The tool refused its arguments: ${failure.field ?? "an argument"} ${problem}${more}.`;
}

/** Disclose projected tool metadata or the service-defined group members, without showing arguments or raw tool output. */
function ToolActivityDetails({ item, groupEntries, projectSuspended }: {
  readonly item: AgentLiveStreamEntry;
  readonly groupEntries?: readonly AgentLiveStreamEntry[];
  readonly projectSuspended: boolean;
}) {
  const group = groupEntries === undefined ? undefined : item.toolGroup;
  const status = group === undefined ? item.status ?? "working"
    : group.failedCount > 0 ? "failed" : group.runningCount > 0 ? "working" : "succeeded";
  return (
    <details className={`agent-work-narrative__tool agent-work-narrative__tool--${projectSuspended && status === "working" ? "paused" : status}${group === undefined ? "" : " agent-work-narrative__tool-group"}`}>
      <summary>
        <span className="agent-work-narrative__tool-icon" aria-hidden="true">
          <FactoryIcon name={group === undefined ? toolIcon(item) : "activity"} size={16} />
        </span>
        <span className="agent-work-narrative__tool-label">{group?.summary ?? item.body}</span>
        <span className="agent-work-narrative__tool-disclosure" aria-hidden="true" />
      </summary>
      {group !== undefined ? (
        <ol className="agent-work-narrative__tool-group-calls" aria-label="Grouped tool calls">
          {groupEntries!.map((call) => <li key={call.streamId}><ToolActivityDetails item={call} projectSuspended={projectSuspended} /></li>)}
        </ol>
      ) : (
        <>
          <dl className="agent-work-narrative__tool-details">
            <div><dt>Operation</dt><dd>{item.toolName ?? item.toolDisplayName ?? "Agent tool"}</dd></div>
            {item.mcpServerName !== undefined && <div><dt>MCP server</dt><dd>{item.mcpServerName}</dd></div>}
            <div><dt>Result</dt><dd>{toolOutcomeLabel(item.status, projectSuspended)}</dd></div>
            <div><dt>Observed</dt><dd><time dateTime={item.committedAt}>{formatNarrativeInstant(item.committedAt)}</time></dd></div>
            {item.durationMs !== undefined && <div><dt>Elapsed</dt><dd>{formatToolDuration(item.durationMs)}</dd></div>}
            {item.status === "failed" && item.toolFailure !== undefined && <div><dt>Reason</dt><dd>{item.toolFailure.reasonCode}</dd></div>}
          </dl>
          {item.toolName === undefined && GENERIC_MCP_DISPLAY_NAMES.has(item.toolDisplayName ?? "") && <p className="agent-work-narrative__tool-privacy-note">The exact operation name is unavailable for this activity. Arguments and raw tool output remain private.</p>}
          {item.status === "failed" && <p className="agent-work-narrative__tool-failure-note">{toolFailureNote(item.toolFailure)} Raw command output remains private.</p>}
        </>
      )}
    </details>
  );
}

/** Format an observed duration with suitable millisecond, second or minute precision. */
function formatToolDuration(durationMs: number): string {
  if (durationMs < 1_000) return `${durationMs} ms`;
  if (durationMs < 60_000) {
    const seconds = Math.round(durationMs / 100) / 10;
    return `${seconds} s`;
  }
  const totalSeconds = Math.round(durationMs / 1_000);
  return `${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s`;
}

/** Localize a recorded instant for display and preserve the original text if it is not parseable. */
function formatNarrativeInstant(value: string): string {
  const instant = new Date(value);
  if (Number.isNaN(instant.valueOf())) return value;
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(instant);
}

/** Choose visual emphasis from agent lifecycle status rather than the state of one assigned Task. */
function statusTone(
  status: AgentActivityStatus,
): "quiet" | "active" | "attention" | "failed" {
  if (status === "failed") return "failed";
  if (status === "attention") return "attention";
  if (["recovering", "starting", "responding", "working", "checking"].includes(status)) {
    return "active";
  }
  return "quiet";
}

/** UI-120/123/165: an unconfirmed tool effect needs receipt recovery rather than a provider change. */
function isReceiptRecoveryReason(reasonCode: string | undefined): boolean {
  return reasonCode === "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN" ||
    reasonCode === "PERSISTENT_BACKEND_ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN";
}

/** Label the observed agent lifecycle, including local-model startup and consultant runtime readiness. */
function activityStatusLabel(entry: AgentActivityEntry): string {
  if (entry.status === "starting" && entry.reasonCode === "PROJECT_RUNTIME_OLLAMA_WAITING") return "Waiting for Ollama";
  if (entry.status === "ready" && entry.responsibility === "consultant") {
    return "Runtime available";
  }
  if (
    entry.control !== undefined &&
    (entry.agent.runtimeKind === "ollama-local")
  ) {
    if (entry.status === "starting") return "Starting local model";
    if (entry.status === "working") return "Working";
  }
  return STATUS_LABELS[entry.status];
}

/** Prefer a supplied operational stage and work coordinate when a more specific activity description is available. */
function observedLabel(observed: ObservedActivityDetail | undefined): string | undefined {
  if (observed === undefined) return undefined;
  switch (observed.stage) {
    case "working":
      return observed.workItemId === undefined
        ? "Working"
        : `Working on ${observed.workItemId}`;
    case "runningCommand":
      return commandLabel(observed.commandCategory);
    case "checking":
      return observed.checkName === undefined
        ? "Verification is running"
        : `Verifying ${observed.checkName}`;
    case "startingPreview":
      return "Starting delivery Preview";
    case "preparingResponse":
      return "Preparing a response";
  }
}

/** Describe the bounded command category without exposing the command itself. */
function commandLabel(
  category: ObservedActivityDetail["commandCategory"],
): string {
  switch (category) {
    case "filesystem":
      return "Working with project files";
    case "build":
      return "Running a build";
    case "test":
      return "Running tests";
    case "browser":
      return "Checking the Preview";
    case "versionControl":
      return "Working with version control";
    case "other":
    default:
      return "Running a command";
  }
}
