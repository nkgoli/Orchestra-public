/** ADR-345: remote-chat types are generated from the versioned schema and existing cockpit references. */
export type * from './remote-chat.v1.js';
import type { RemoteChatRequest, RemoteChatDelivery, RemoteChatResult, RemoteChatBrowserResult, RemoteChatEnrollmentRequest, RemoteChatEnrollment, RemoteChatPairingRequest, RemoteChatPairing, RemoteChatSessionRequest, RemoteChatSession, RemoteChatPollRequest, RemoteChatPollResponse, RemoteChatResultRequest, RemoteChatConnection, RemoteChatComputerSessions, RemoteChatSnapshot, RemoteChatHistory } from './remote-chat.v1.js';
/** Validate an allowlisted operation envelope without caller-supplied authority or network targets. */
export function parseRemoteChatRequest(value: unknown): RemoteChatRequest;
/** Validate the gateway-issued session, project and deadline binding before local dispatch. */
export function parseRemoteChatDelivery(value: unknown): RemoteChatDelivery;
/** Validate a computer result bound to its remote session and original request. */
export function parseRemoteChatResult(value: unknown): RemoteChatResult;
/** Validate the local-service result returned to its originating browser request. */
export function parseRemoteChatBrowserResult(value: unknown): RemoteChatBrowserResult;
/** Validate the explicitly enrolled computer identity and display label. */
export function parseRemoteChatEnrollmentRequest(value: unknown): RemoteChatEnrollmentRequest;
/** Validate computer credentials issued only to the enrolling desktop. */
export function parseRemoteChatEnrollment(value: unknown): RemoteChatEnrollment;
/** Validate the project selected by the desktop owner for a new pairing. */
export function parseRemoteChatPairingRequest(value: unknown): RemoteChatPairingRequest;
/** Validate the short-lived single-use pairing capability shown to the owner. */
export function parseRemoteChatPairing(value: unknown): RemoteChatPairing;
/** Validate a browser's pairing exchange without accepting caller-selected scopes. */
export function parseRemoteChatSessionRequest(value: unknown): RemoteChatSessionRequest;
/** Validate the computer/project scope and expiry of an issued browser session. */
export function parseRemoteChatSession(value: unknown): RemoteChatSession;
/** Validate the current outbound desktop connection identity. */
export function parseRemoteChatPollRequest(value: unknown): RemoteChatPollRequest;
/** Validate bounded deliveries without introducing a persistent or offline work queue. */
export function parseRemoteChatPollResponse(value: unknown): RemoteChatPollResponse;
/** Validate a result submitted by the current desktop connection. */
export function parseRemoteChatResultRequest(value: unknown): RemoteChatResultRequest;
/** Validate gateway-authored presence and scope information. */
export function parseRemoteChatConnection(value: unknown): RemoteChatConnection;
/** ADR-368: validate a computer's paired-browser sessions, which carry no credential, for the desktop's phone list. */
export function parseRemoteChatComputerSessions(value: unknown): RemoteChatComputerSessions;
/** Validate the main-chat projection and existing committed-chat semantics. */
export function parseRemoteChatSnapshot(value: unknown): RemoteChatSnapshot;
/** Validate a bounded main-channel history page and its service-authored cursor. */
export function parseRemoteChatHistory(value: unknown): RemoteChatHistory;
