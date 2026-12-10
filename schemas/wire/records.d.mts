/** Shared record parser signatures for registry reads and cockpit delivery metadata. */

import type { ProjectTeamPreview, ProjectWorkspaceTeam, GitChangeReference, SubmittedOutputReference } from './cockpit.v1.js';

/** Select up to three ordered portraits and validate the reported overflow count. */
export function parseProjectTeamPreview(value: unknown): ProjectTeamPreview;
/** Select the Manager/Consultant roster and reject retired team configuration. */
export function parseWorkspaceTeam(value: unknown): ProjectWorkspaceTeam;
/** Check typed Git card references and source-message/candidate uniqueness without reading Git. */
export function validateGitChangeReferences(value: unknown): asserts value is readonly GitChangeReference[];
/** Check submitted-output coordinates and revision spelling without loading the output. */
export function validateSubmittedOutputReference(value: unknown): asserts value is SubmittedOutputReference;
