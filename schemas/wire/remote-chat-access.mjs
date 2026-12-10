/** ADR-368/P10REMOTEWIRE-01: the shared phone access wire parser. The generated shape check is the only DTO; the client renders what the service authored. */

import remoteChatAccess from './remote-chat-access.v1.validator.mjs';

/** A time the service or the gateway authored must be one a clock can show. */
function isTime(value) {
  return Number.isFinite(Date.parse(value));
}

/** Validate the phone access view and return a detached copy. */
export function parseRemoteChatAccess(value) {
  if (!remoteChatAccess(value)) throw new Error('REMOTE_CHAT_ACCESS_INVALID');
  const access = value.access;
  if (access.state === 'on') {
    const phones = access.phones ?? [];
    if ((access.pairing !== undefined && !isTime(access.pairing.expiresAt)) ||
        phones.some((phone) => !isTime(phone.expiresAt) || (phone.pairedAt !== undefined && !isTime(phone.pairedAt))) ||
        new Set(phones.map((phone) => phone.sessionId)).size !== phones.length) {
      throw new Error('REMOTE_CHAT_ACCESS_INVALID');
    }
  }
  return structuredClone(value);
}
