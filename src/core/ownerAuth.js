'use strict';

const { normalizeJid, numberToJid, isOwnerJid } = require('../utils/jidUtils');
const config   = require('../config');
const logger   = require('../utils/logger');
const eventBus = require('./eventBus');

/**
 * OwnerAuth
 *
 * Resolves and validates the bot owner identity against the WhatsApp server.
 * Never trusts raw phone number comparison alone. Always calls onWhatsApp()
 * to get the server-assigned JID (and any lid variants).
 *
 * ownerIds = array of all known JIDs for the owner (may include @lid form)
 */
class OwnerAuth {
  constructor() {
    /** @type {string[]} */
    this.ownerIds = [];
    this._resolved = false;
    this._sock = null;
  }

  /**
   * Bind a Baileys socket instance.
   * Called every time a new connection is established (including reconnects).
   * @param {import('@whiskeysockets/baileys').WASocket} sock
   */
  bindSocket(sock) {
    this._sock = sock;
    this._resolved = false;
    logger.info('[OwnerAuth] Socket bound. Owner resolution pending.');
  }

  /**
   * Resolve owner identity against WhatsApp servers.
   * Must be called after connection is open (connection.update → 'open').
   *
   * Sets this.ownerIds with all server-confirmed JIDs for the owner.
   */
  async resolve() {
    if (!this._sock) {
      throw new Error('[OwnerAuth] Cannot resolve: no socket bound.');
    }

    const rawNumber = config.identity.ownerNumber;
    logger.info(`[OwnerAuth] Resolving owner: ${rawNumber}`);

    let results;
    try {
      results = await this._sock.onWhatsApp(rawNumber);
    } catch (err) {
      logger.error({ err }, '[OwnerAuth] onWhatsApp() call failed');
      eventBus.emit('owner:resolution_failed', { reason: err.message });
      throw err;
    }

    if (!results || results.length === 0) {
      const msg = `[OwnerAuth] Owner number ${rawNumber} is not registered on WhatsApp.`;
      logger.error(msg);
      eventBus.emit('owner:resolution_failed', { reason: 'not_registered' });
      throw new Error(msg);
    }

    // Build full ownerIds set from all server-returned identities
    const ids = new Set();

    // Always include the canonical JID from config as baseline
    ids.add(numberToJid(rawNumber));

    for (const entry of results) {
      if (entry.jid) ids.add(normalizeJid(entry.jid));
      // WA may return lid (linked-device identity)
      if (entry.lid) ids.add(normalizeJid(entry.lid));
    }

    this.ownerIds = Array.from(ids);
    this._resolved = true;

    logger.info({ ownerIds: this.ownerIds }, '[OwnerAuth] Owner resolved ✓');
    eventBus.emit('owner:resolved', { ownerIds: this.ownerIds });
  }

  /**
   * Check if a given JID belongs to the owner.
   * @param {string} jid
   * @returns {boolean}
   */
  isOwner(jid) {
    if (!this._resolved || this.ownerIds.length === 0) {
      logger.warn('[OwnerAuth] isOwner() called before resolution.');
      return false;
    }
    return isOwnerJid(jid, this.ownerIds);
  }

  /**
   * Force a re-resolution (e.g., after reconnect or contact update).
   */
  async revalidate() {
    logger.info('[OwnerAuth] Re-validating owner identity...');
    this._resolved = false;
    this.ownerIds  = [];
    await this.resolve();
  }

  get isResolved() {
    return this._resolved;
  }
}

// Singleton
const ownerAuth = new OwnerAuth();
module.exports = ownerAuth;
