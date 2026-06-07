'use strict';

/**
 * JID Utilities
 * WhatsApp JIDs come in multiple forms. All comparisons must be normalized.
 *
 * Forms:
 *  - Individual DM  : 6281234567890@s.whatsapp.net
 *  - Group          : 120363xxxxxxxxxx@g.us
 *  - Broadcast list : status@broadcast
 *  - LID variant    : <lid>@lid  (newer WA accounts)
 */

/**
 * Normalize any JID string to a canonical form.
 * Strips device part (e.g. :5) from group participant JIDs.
 */
function normalizeJid(jid) {
  if (!jid) return '';
  // Remove device suffix: 6281234@s.whatsapp.net:5 → 6281234@s.whatsapp.net
  return jid.replace(/:\d+/, '');
}

/**
 * Extract the phone number part from a JID.
 */
function jidToNumber(jid) {
  return normalizeJid(jid).split('@')[0];
}

/**
 * Build a standard individual JID from a phone number string.
 */
function numberToJid(number) {
  return `${String(number).replace(/\D/g, '')}@s.whatsapp.net`;
}

/**
 * Check if a JID is a group.
 */
function isGroup(jid) {
  return normalizeJid(jid).endsWith('@g.us');
}

/**
 * Check if a JID is the status broadcast.
 */
function isStatus(jid) {
  return normalizeJid(jid) === 'status@broadcast';
}

/**
 * Compare two JIDs, ignoring device suffix.
 */
function jidEquals(a, b) {
  return normalizeJid(a) === normalizeJid(b);
}

/**
 * Check if a JID matches any entry in a set of known owner IDs.
 * ownerIds can contain multiple JIDs (e.g. regular + lid).
 *
 * @param {string}   jid      - Incoming sender JID
 * @param {string[]} ownerIds - Validated owner identity set
 */
function isOwnerJid(jid, ownerIds) {
  const normalized = normalizeJid(jid);
  return ownerIds.some(id => normalizeJid(id) === normalized);
}

module.exports = {
  normalizeJid,
  jidToNumber,
  numberToJid,
  isGroup,
  isStatus,
  jidEquals,
  isOwnerJid,
};
