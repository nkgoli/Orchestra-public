/** ADR-345/FR-REMOTE-010/UI-174: generated shape checks for remote main chat; shared cockpit semantics remain authoritative. */
import wire from './remote-chat.v1.validator.mjs';
import { validateChatImageGallery } from './chat-image-gallery-semantics.mjs';
import { validateCommittedEntry, validateChatHistoryWindow, uniqueEventIds } from './cockpit-semantics.mjs';

/** Validate one named wire value before returning a detached process-boundary value. */
function parse(kind, value) {
  if (!wire({ kind, value })) throw new Error('REMOTE_CHAT_WIRE_INVALID');
  return structuredClone(value);
}

/** Validate an allowlisted operation envelope without caller-supplied authority or network targets. */
export function parseRemoteChatRequest(value) {
  const parsed = parse('RemoteChatRequest', value);
  return parsed;
}

/** Validate the gateway-issued session, project and deadline binding before local dispatch. */
export function parseRemoteChatDelivery(value) {
  const parsed = parse('RemoteChatDelivery', value);
  return parsed;
}

/** Validate a computer result bound to its remote session and original request. */
export function parseRemoteChatResult(value) {
  const parsed = parse('RemoteChatResult', value);
  return parsed;
}

/** Validate the local-service result returned to its originating browser request. */
export function parseRemoteChatBrowserResult(value) {
  const parsed = parse('RemoteChatBrowserResult', value);
  return parsed;
}

/** Validate the explicitly enrolled computer identity and display label. */
export function parseRemoteChatEnrollmentRequest(value) {
  const parsed = parse('RemoteChatEnrollmentRequest', value);
  return parsed;
}

/** Validate computer credentials issued only to the enrolling desktop. */
export function parseRemoteChatEnrollment(value) {
  const parsed = parse('RemoteChatEnrollment', value);
  return parsed;
}

/** Validate the project selected by the desktop owner for a new pairing. */
export function parseRemoteChatPairingRequest(value) {
  const parsed = parse('RemoteChatPairingRequest', value);
  return parsed;
}

/** Validate the short-lived single-use pairing capability shown to the owner. */
export function parseRemoteChatPairing(value) {
  const parsed = parse('RemoteChatPairing', value);
  return parsed;
}

/** Validate a browser's pairing exchange without accepting caller-selected scopes. */
export function parseRemoteChatSessionRequest(value) {
  const parsed = parse('RemoteChatSessionRequest', value);
  return parsed;
}

/** Validate the computer/project scope and expiry of an issued browser session. */
export function parseRemoteChatSession(value) {
  const parsed = parse('RemoteChatSession', value);
  return parsed;
}

/** Validate the current outbound desktop connection identity. */
export function parseRemoteChatPollRequest(value) {
  const parsed = parse('RemoteChatPollRequest', value);
  return parsed;
}

/** Validate bounded deliveries without introducing a persistent or offline work queue. */
export function parseRemoteChatPollResponse(value) {
  const parsed = parse('RemoteChatPollResponse', value);
  return parsed;
}

/** Validate a result submitted by the current desktop connection. */
export function parseRemoteChatResultRequest(value) {
  const parsed = parse('RemoteChatResultRequest', value);
  return parsed;
}

/** Validate gateway-authored presence and scope information. */
export function parseRemoteChatConnection(value) {
  const parsed = parse('RemoteChatConnection', value);
  return parsed;
}

/** ADR-368: validate a computer's paired-browser sessions, which carry no credential, for the desktop's phone list. */
export function parseRemoteChatComputerSessions(value) {
  const parsed = parse('RemoteChatComputerSessions', value);
  if (new Set(parsed.sessions.map((session) => session.sessionId)).size !== parsed.sessions.length) throw new Error('REMOTE_CHAT_WIRE_INVALID');
  return parsed;
}

/** Validate the main-chat projection and existing committed-chat semantics. */
export function parseRemoteChatSnapshot(value) {
  const parsed = parse('RemoteChatSnapshot', value);
  const projection = parsed.projection;
  if (projection.chatImageGallery !== undefined) validateChatImageGallery(projection.chatImageGallery);
  if (projection.scope.projectId !== projection.loadedProjectId ||
      projection.committed.some(entry => entry.channelId !== projection.selectedChannelId) ||
      projection.provisional.some(entry => entry.channelId !== projection.selectedChannelId)) {
    throw new Error('REMOTE_CHAT_SCOPE_INVALID');
  }
  uniqueEventIds(parsed.projection.committed);
  for (const entry of parsed.projection.committed) validateCommittedEntry(entry);
  if (parsed.projection.committedHistory !== undefined) validateChatHistoryWindow(parsed.projection.committedHistory, 'REMOTE_CHAT_HISTORY_INVALID');
  const progress = projection.agentProgress;
  if (progress !== undefined) {
    const agentIds = new Set();
    const taskIds = new Set();
    if (progress.rosterCount !== progress.agents.length || progress.activeAgentCount > progress.rosterCount) {
      throw new Error('REMOTE_CHAT_PROGRESS_INVALID');
    }
    for (const agent of progress.agents) {
      if (agentIds.has(agent.id) || agent.activeTaskCount !== agent.tasks.length) throw new Error('REMOTE_CHAT_PROGRESS_INVALID');
      agentIds.add(agent.id);
      for (const task of agent.tasks) {
        if (taskIds.has(task.id) || (task.execution !== undefined && task.state !== 'IN_PROGRESS')) throw new Error('REMOTE_CHAT_PROGRESS_INVALID');
        taskIds.add(task.id);
      }
    }
  }
  return parsed;
}

/** Validate a bounded main-channel history page and its service-authored cursor. */
export function parseRemoteChatHistory(value) {
  const parsed = parse('RemoteChatHistory', value);
  uniqueEventIds(parsed.messages);
  for (const entry of parsed.messages) validateCommittedEntry(entry);
  validateChatHistoryWindow(parsed.history, 'REMOTE_CHAT_HISTORY_INVALID');
  return parsed;
}
