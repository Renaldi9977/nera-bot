'use strict';

const path    = require('path');
const fs      = require('fs');
const NodeCache = require('node-cache');
const config   = require('../config');
const logger   = require('../utils/logger');
const eventBus = require('../core/eventBus');

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * MEMORY ENGINE  (sql.js backend — pure JS, no native compilation)
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Tiga layer memori:
 *
 *  Layer 1 — SHORT-TERM  (NodeCache in-memory, TTL 30 menit)
 *    Sliding window percakapan aktif per chat.
 *
 *  Layer 2 — LONG-TERM   (SQLite via sql.js → file .db)
 *    Fakta stabil, profil user, profil chat.
 *
 *  Layer 3 — BEHAVIORAL LOG (SQLite append-only)
 *    Event stream: pesan, command, reply, keputusan, error.
 *    Retention 90 hari, auto-prune saat startup.
 *
 * sql.js notes:
 *  - Synchronous API, mirip better-sqlite3
 *  - Database hidup di RAM → wajib di-export ke file setelah setiap write
 *  - _persist() dipanggil setelah setiap operasi tulis
 */

const SHORT_TERM_TTL     = 30 * 60;   // detik
const SHORT_TERM_WINDOW  = 20;
const BEHAVIORAL_RETENTION_DAYS = 90;

class MemoryEngine {
  constructor() {
    this._dataDir  = config.system.dataDir;
    this._dbPath   = path.join(this._dataDir, 'memory.db');
    this._db       = null;
    this._SQL      = null;
    this._stm      = new NodeCache({ stdTTL: SHORT_TERM_TTL, checkperiod: 120, useClones: false });
    this._ready    = false;
    // Debounce persist: hindari terlalu sering tulis ke disk
    this._persistTimer = null;
  }

  // ── Initialization ──────────────────────────────────────────────────────────

  /**
   * Inisialisasi async — harus di-await dari index.js
   */
  async init() {
    fs.mkdirSync(this._dataDir, { recursive: true });

    // Load sql.js (pure JS SQLite)
    const initSqlJs = require('sql.js');
    this._SQL = await initSqlJs();

    // Load existing DB file atau buat baru
    if (fs.existsSync(this._dbPath)) {
      const fileBuffer = fs.readFileSync(this._dbPath);
      this._db = new this._SQL.Database(fileBuffer);
      logger.info('[Memory] Loaded existing database.');
    } else {
      this._db = new this._SQL.Database();
      logger.info('[Memory] Created new database.');
    }

    this._db.run('PRAGMA journal_mode = WAL');
    this._db.run('PRAGMA foreign_keys = ON');

    this._migrate();
    this._pruneOldEvents();
    this._persist(); // simpan setelah migrate

    this._ready = true;
    logger.info('[Memory] Engine initialized ✓');
  }

  _migrate() {
    this._db.run(`
      CREATE TABLE IF NOT EXISTS facts (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        scope       TEXT    NOT NULL,
        key         TEXT    NOT NULL,
        value       TEXT    NOT NULL,
        source      TEXT,
        confidence  REAL    DEFAULT 1.0,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        UNIQUE(scope, key) ON CONFLICT REPLACE
      )
    `);
    this._db.run(`
      CREATE TABLE IF NOT EXISTS user_profiles (
        user_jid      TEXT    PRIMARY KEY,
        display_name  TEXT,
        language      TEXT,
        preferences   TEXT,
        last_seen     INTEGER,
        message_count INTEGER DEFAULT 0,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      )
    `);
    this._db.run(`
      CREATE TABLE IF NOT EXISTS chat_profiles (
        chat_jid      TEXT    PRIMARY KEY,
        chat_type     TEXT,
        display_name  TEXT,
        active_topic  TEXT,
        metadata      TEXT,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      )
    `);
    this._db.run(`
      CREATE TABLE IF NOT EXISTS events (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type  TEXT    NOT NULL,
        chat_jid    TEXT,
        user_jid    TEXT,
        content     TEXT,
        metadata    TEXT,
        timestamp   INTEGER NOT NULL
      )
    `);
    this._db.run(`CREATE INDEX IF NOT EXISTS idx_events_chat ON events(chat_jid, timestamp)`);
    this._db.run(`CREATE INDEX IF NOT EXISTS idx_events_user ON events(user_jid, timestamp)`);
    this._db.run(`CREATE INDEX IF NOT EXISTS idx_facts_scope ON facts(scope)`);
  }

  _pruneOldEvents() {
    const cutoff = Date.now() - (BEHAVIORAL_RETENTION_DAYS * 24 * 3600 * 1000);
    this._db.run('DELETE FROM events WHERE timestamp < ?', [cutoff]);
    logger.debug(`[Memory] Old events pruned (cutoff: ${BEHAVIORAL_RETENTION_DAYS}d)`);
  }

  /**
   * Simpan database ke file. Di-debounce 500ms supaya burst write tidak
   * membebani disk tapi tetap terjamin tersimpan.
   */
  _persist() {
    if (this._persistTimer) clearTimeout(this._persistTimer);
    this._persistTimer = setTimeout(() => {
      try {
        const data   = this._db.export();
        const buffer = Buffer.from(data);
        fs.writeFileSync(this._dbPath, buffer);
      } catch (err) {
        logger.warn({ err }, '[Memory] Failed to persist DB to disk (non-fatal).');
      }
    }, 500);
  }

  // ── Helper: query satu baris ────────────────────────────────────────────────

  _getOne(sql, params = []) {
    const stmt = this._db.prepare(sql);
    stmt.bind(params);
    const row = stmt.step() ? stmt.getAsObject() : null;
    stmt.free();
    return row;
  }

  // ── Helper: query banyak baris ─────────────────────────────────────────────

  _getAll(sql, params = []) {
    const stmt = this._db.prepare(sql);
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
  }

  _assertReady() {
    if (!this._ready) throw new Error('[Memory] Engine not initialized. Await init() first.');
  }

  // ── SHORT-TERM MEMORY ───────────────────────────────────────────────────────

  pushShortTerm(chatId, message) {
    const key    = `short:${chatId}`;
    const window = this._stm.get(key) || [];

    window.push({
      role:    message.role,
      content: message.content,
      sender:  message.sender || null,
      ts:      message.ts || Date.now(),
    });

    if (window.length > SHORT_TERM_WINDOW) {
      window.splice(0, window.length - SHORT_TERM_WINDOW);
    }

    this._stm.set(key, window);
  }

  getShortTerm(chatId) {
    return this._stm.get(`short:${chatId}`) || [];
  }

  clearShortTerm(chatId) {
    this._stm.del(`short:${chatId}`);
  }

  // ── LONG-TERM: FACTS ────────────────────────────────────────────────────────

  setFact(scope, key, value, opts = {}) {
    this._assertReady();
    const now = Date.now();
    this._db.run(
      `INSERT INTO facts (scope, key, value, source, confidence, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [scope, key, String(value), opts.source || null, opts.confidence ?? 1.0, now, now]
    );
    this._persist();
    logger.debug({ scope, key }, '[Memory] Fact written.');
    eventBus.emit('memory:written', { layer: 'long_term', scope, key });
  }

  getFact(scope, key) {
    this._assertReady();
    return this._getOne('SELECT * FROM facts WHERE scope = ? AND key = ?', [scope, key]);
  }

  getAllFacts(scope) {
    this._assertReady();
    return this._getAll('SELECT * FROM facts WHERE scope = ? ORDER BY updated_at DESC', [scope]);
  }

  deleteFact(scope, key) {
    this._assertReady();
    this._db.run('DELETE FROM facts WHERE scope = ? AND key = ?', [scope, key]);
    this._persist();
  }

  // ── LONG-TERM: USER PROFILES ────────────────────────────────────────────────

  touchUserProfile(userJid, updates = {}) {
    this._assertReady();
    const now      = Date.now();
    const existing = this._getOne('SELECT * FROM user_profiles WHERE user_jid = ?', [userJid]);

    if (existing) {
      let prefs = existing.preferences || '{}';
      if (updates.preferences) {
        try {
          prefs = JSON.stringify({ ...JSON.parse(prefs), ...updates.preferences });
        } catch (_) { /* keep existing */ }
      }
      this._db.run(
        `UPDATE user_profiles
         SET display_name  = COALESCE(?, display_name),
             language      = COALESCE(?, language),
             preferences   = ?,
             last_seen     = ?,
             message_count = message_count + 1,
             updated_at    = ?
         WHERE user_jid = ?`,
        [updates.display_name || null, updates.language || null, prefs, now, now, userJid]
      );
    } else {
      this._db.run(
        `INSERT INTO user_profiles
           (user_jid, display_name, language, preferences, last_seen, message_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
        [userJid, updates.display_name || null, updates.language || null,
         updates.preferences ? JSON.stringify(updates.preferences) : null,
         now, now, now]
      );
    }
    this._persist();
  }

  getUserProfile(userJid) {
    this._assertReady();
    const row = this._getOne('SELECT * FROM user_profiles WHERE user_jid = ?', [userJid]);
    if (!row) return null;
    return {
      ...row,
      preferences: row.preferences ? JSON.parse(row.preferences) : {},
    };
  }

  // ── LONG-TERM: CHAT PROFILES ────────────────────────────────────────────────

  touchChatProfile(chatJid, chatType, updates = {}) {
    this._assertReady();
    const now      = Date.now();
    const existing = this._getOne('SELECT * FROM chat_profiles WHERE chat_jid = ?', [chatJid]);

    if (existing) {
      let meta = existing.metadata || '{}';
      if (updates.metadata) {
        try { meta = JSON.stringify({ ...JSON.parse(meta), ...updates.metadata }); } catch (_) {}
      }
      this._db.run(
        `UPDATE chat_profiles
         SET display_name = COALESCE(?, display_name),
             active_topic = COALESCE(?, active_topic),
             metadata     = ?,
             updated_at   = ?
         WHERE chat_jid = ?`,
        [updates.display_name || null, updates.active_topic || null, meta, now, chatJid]
      );
    } else {
      this._db.run(
        `INSERT INTO chat_profiles (chat_jid, chat_type, display_name, active_topic, metadata, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [chatJid, chatType,
         updates.display_name || null, updates.active_topic || null,
         updates.metadata ? JSON.stringify(updates.metadata) : null,
         now, now]
      );
    }
    this._persist();
  }

  // ── BEHAVIORAL LOG ──────────────────────────────────────────────────────────

  logEvent(event) {
    if (!this._ready) return;
    try {
      this._db.run(
        `INSERT INTO events (event_type, chat_jid, user_jid, content, metadata, timestamp)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          event.type,
          event.chatJid  || null,
          event.userJid  || null,
          event.content  ? String(event.content).substring(0, 500) : null,
          event.metadata ? JSON.stringify(event.metadata) : null,
          Date.now(),
        ]
      );
      this._persist();
    } catch (err) {
      logger.warn({ err }, '[Memory] Failed to log event (non-fatal).');
    }
  }

  // ── RETRIEVAL LAYER ─────────────────────────────────────────────────────────

  retrieveContext(chatId, userId) {
    this._assertReady();

    const recentMessages = this.getShortTerm(chatId).slice(-8);

    const profile    = this.getUserProfile(userId);
    const userProfile = profile
      ? { name: profile.display_name, language: profile.language, msgCount: profile.message_count }
      : null;

    const chatFacts   = this.getAllFacts(chatId).slice(0, 5);
    const globalFacts = this.getAllFacts('global').slice(0, 5);

    const recentDecisions = this._getAll(
      `SELECT content, metadata, timestamp FROM events
       WHERE chat_jid = ? AND event_type = 'decision'
       ORDER BY timestamp DESC LIMIT 3`,
      [chatId]
    ).map(d => ({
      content:  d.content,
      metadata: d.metadata ? JSON.parse(d.metadata) : {},
      ts:       d.timestamp,
    }));

    return { recentMessages, userProfile, chatFacts, globalFacts, recentDecisions };
  }

  // ── Stats ───────────────────────────────────────────────────────────────────

  getStats() {
    this._assertReady();
    return {
      facts:    (this._getOne('SELECT COUNT(*) AS n FROM facts') || {}).n || 0,
      users:    (this._getOne('SELECT COUNT(*) AS n FROM user_profiles') || {}).n || 0,
      chats:    (this._getOne('SELECT COUNT(*) AS n FROM chat_profiles') || {}).n || 0,
      events:   (this._getOne('SELECT COUNT(*) AS n FROM events') || {}).n || 0,
      stm_keys: this._stm.keys().length,
    };
  }
}

// Singleton
const memoryEngine = new MemoryEngine();
module.exports = memoryEngine;
