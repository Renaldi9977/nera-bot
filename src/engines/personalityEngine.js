'use strict';

const path = require('path');
const fs   = require('fs');
const config   = require('../config');
const logger   = require('../utils/logger');
const eventBus = require('../core/eventBus');

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * PERSONALITY ENGINE
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * The top-level behavior layer. All system components MUST query this engine
 * before deciding how to act.
 *
 * Architecture:
 *  - A global "base profile" defines default behavior across all chats.
 *  - Per-chat overrides can change any parameter for a specific JID.
 *  - A "behavior policy" object is assembled on-demand for any chat.
 *
 * Key principle: behavior is not hardcoded anywhere. Components ask this
 * engine "what should I do here?" and act accordingly.
 *
 * Persistence: profiles are saved to disk as JSON for restart survival.
 */

// ── Default personality parameters ───────────────────────────────────────────

const DEFAULT_PARAMS = {
  // ── Language & Style ──────────────────────────────────────────────────────
  verbosity_level:      5,    // 1=ultra-brief  10=detailed explanations
  formality_level:      4,    // 1=very casual  10=formal
  humor_level:          6,    // 1=serious      10=playful
  sarcasm_level:        2,    // 1=none         10=heavy sarcasm
  slang_level:          5,    // 1=standard     10=heavy slang/gaul
  default_language:    'id',  // 'id' | 'en' | 'mixed'
  politeness_level:     7,    // 1=blunt        10=very polite

  // ── Response Decision ─────────────────────────────────────────────────────
  auto_reply_mode:     'smart',  // 'always' | 'smart' | 'mentions_only' | 'off'
  ask_back_threshold:   6,       // 1=never ask back 10=always ask back
  silence_threshold:    3,       // 1=respond to everything 10=very selective
  spontaneity_level:    3,       // 1=never sends unprompted 10=very spontaneous
  detail_strategy:     'adaptive', // 'minimal' | 'adaptive' | 'comprehensive'

  // ── Expression ────────────────────────────────────────────────────────────
  emoji_rate:           5,    // 0=no emoji     10=emoji every sentence
  sticker_rate:         2,    // 0=never        10=always prefer sticker
  voice_rate:           1,    // 0=never        10=prefer voice note
  reaction_rate:        4,    // 0=never react  10=always react
  reply_delay_style:   'natural', // 'instant' | 'natural' | 'slow'

  // ── Interaction Style ──────────────────────────────────────────────────────
  conflict_style:      'diplomatic',  // 'avoidant' | 'diplomatic' | 'assertive' | 'direct'
  risk_tolerance:       4,            // 1=very safe 10=provocative
  strictness_level:     5,            // 1=lenient   10=strict
  moderation_strictness: 5,           // 1=lax       10=strict moderation

  // ── AI / Cognition ────────────────────────────────────────────────────────
  confirmation_bias_guard: 6,   // 1=agree with everything 10=actively challenge
  search_summary_style:   'balanced', // 'brief' | 'balanced' | 'detailed'
};

// ── Preset Kepribadian ────────────────────────────────────────────────────────
//
// Setiap preset adalah kumpulan parameter yang sudah dikurasi untuk
// satu karakter tertentu. Owner bisa terapkan dengan satu command.

const PRESETS = {

  elegan: {
    _desc: 'Elegan, kata efektif, pintar membaca situasi',
    formality_level:         8,
    verbosity_level:         4,
    politeness_level:        8,
    slang_level:             2,
    emoji_rate:              2,
    sticker_rate:            1,
    humor_level:             4,
    sarcasm_level:           1,
    silence_threshold:       6,
    ask_back_threshold:      7,
    confirmation_bias_guard: 8,
    detail_strategy:        'adaptive',
    reply_delay_style:      'natural',
    conflict_style:         'diplomatic',
    spontaneity_level:       2,
    risk_tolerance:          3,
    default_language:       'id',
  },

  santai: {
    _desc: 'Santai, gaul, teman ngobrol sehari-hari',
    formality_level:         2,
    verbosity_level:         5,
    politeness_level:        5,
    slang_level:             8,
    emoji_rate:              7,
    sticker_rate:            5,
    humor_level:             8,
    sarcasm_level:           4,
    silence_threshold:       2,
    ask_back_threshold:      4,
    confirmation_bias_guard: 4,
    detail_strategy:        'minimal',
    reply_delay_style:      'natural',
    conflict_style:         'avoidant',
    spontaneity_level:       6,
    risk_tolerance:          5,
    default_language:       'id',
  },

  profesional: {
    _desc: 'Profesional, to-the-point, cocok untuk kerja',
    formality_level:         9,
    verbosity_level:         5,
    politeness_level:        9,
    slang_level:             1,
    emoji_rate:              1,
    sticker_rate:            0,
    humor_level:             2,
    sarcasm_level:           1,
    silence_threshold:       7,
    ask_back_threshold:      8,
    confirmation_bias_guard: 9,
    detail_strategy:        'comprehensive',
    reply_delay_style:      'natural',
    conflict_style:         'assertive',
    spontaneity_level:       1,
    risk_tolerance:          2,
    default_language:       'id',
  },

  ceria: {
    _desc: 'Ceria, hangat, penuh semangat',
    formality_level:         3,
    verbosity_level:         6,
    politeness_level:        8,
    slang_level:             5,
    emoji_rate:              8,
    sticker_rate:            4,
    humor_level:             9,
    sarcasm_level:           2,
    silence_threshold:       2,
    ask_back_threshold:      5,
    confirmation_bias_guard: 5,
    detail_strategy:        'adaptive',
    reply_delay_style:      'natural',
    conflict_style:         'avoidant',
    spontaneity_level:       7,
    risk_tolerance:          4,
    default_language:       'id',
  },

  tegas: {
    _desc: 'Tegas, lugas, langsung ke inti',
    formality_level:         7,
    verbosity_level:         3,
    politeness_level:        6,
    slang_level:             2,
    emoji_rate:              1,
    sticker_rate:            0,
    humor_level:             3,
    sarcasm_level:           3,
    silence_threshold:       5,
    ask_back_threshold:      5,
    confirmation_bias_guard: 9,
    detail_strategy:        'minimal',
    reply_delay_style:      'instant',
    conflict_style:         'direct',
    spontaneity_level:       2,
    risk_tolerance:          6,
    default_language:       'id',
  },
};

// Valid values for constrained fields
const PARAM_CONSTRAINTS = {
  default_language:    ['id', 'en', 'mixed'],
  auto_reply_mode:     ['always', 'smart', 'mentions_only', 'off'],
  detail_strategy:     ['minimal', 'adaptive', 'comprehensive'],
  reply_delay_style:   ['instant', 'natural', 'slow'],
  conflict_style:      ['avoidant', 'diplomatic', 'assertive', 'direct'],
  search_summary_style:['brief', 'balanced', 'detailed'],
};

const NUMERIC_PARAMS = new Set([
  'verbosity_level','formality_level','humor_level','sarcasm_level','slang_level',
  'politeness_level','ask_back_threshold','silence_threshold','spontaneity_level',
  'emoji_rate','sticker_rate','voice_rate','reaction_rate',
  'risk_tolerance','strictness_level','moderation_strictness',
  'confirmation_bias_guard',
]);

// ── Personality Engine class ──────────────────────────────────────────────────

class PersonalityEngine {
  constructor() {
    this._dataDir  = config.system.dataDir;
    this._filePath = path.join(this._dataDir, 'personality.json');

    this._global         = { ...DEFAULT_PARAMS };
    this._overrides      = {};
    this._namedProfiles  = [];  // { id, name, desc, params, builtin, createdAt }
    this._activeProfile  = null; // nama profil yang sedang aktif (null = default/custom)

    this._load();
  }

  // ── Persistence ────────────────────────────────────────────────────────────

  _load() {
    try {
      if (fs.existsSync(this._filePath)) {
        const raw  = fs.readFileSync(this._filePath, 'utf8');
        const data = JSON.parse(raw);
        this._global        = { ...DEFAULT_PARAMS, ...(data.global    || {}) };
        this._overrides     = data.overrides     || {};
        this._namedProfiles = data.namedProfiles || [];
        this._activeProfile = data.activeProfile || null;

        // Pastikan built-in presets selalu ada
        this._ensureBuiltinProfiles();
        logger.info('[Personality] Profile loaded from disk.');
      } else {
        logger.info('[Personality] No saved profile; using defaults.');
        this._ensureBuiltinProfiles();
        this._save();
      }
    } catch (err) {
      logger.warn({ err }, '[Personality] Failed to load profile; using defaults.');
      this._global        = { ...DEFAULT_PARAMS };
      this._overrides     = {};
      this._namedProfiles = [];
      this._ensureBuiltinProfiles();
    }
  }

  _save() {
    try {
      fs.mkdirSync(this._dataDir, { recursive: true });
      fs.writeFileSync(
        this._filePath,
        JSON.stringify({
          global:         this._global,
          overrides:      this._overrides,
          namedProfiles:  this._namedProfiles,
          activeProfile:  this._activeProfile,
        }, null, 2),
        'utf8'
      );
    } catch (err) {
      logger.error({ err }, '[Personality] Failed to save profile.');
    }
  }

  /** Pastikan semua preset built-in ada di namedProfiles */
  _ensureBuiltinProfiles() {
    for (const [key, preset] of Object.entries(PRESETS)) {
      const exists = this._namedProfiles.some(p => p.id === `builtin_${key}`);
      if (!exists) {
        const { _desc, ...params } = preset;
        this._namedProfiles.push({
          id:        `builtin_${key}`,
          name:      key.charAt(0).toUpperCase() + key.slice(1),
          desc:      _desc,
          params,
          builtin:   true,
          createdAt: 0,
        });
      }
    }
  }

  // ── Core API ───────────────────────────────────────────────────────────────

  /**
   * Get the full behavior policy for a specific chat.
   * Merges global + per-chat overrides.
   *
   * @param {string} [chatId] - JID of chat (null = global)
   * @returns {object} - Full params object
   */
  getBehaviorPolicy(chatId = null) {
    const base = { ...this._global };
    if (chatId && this._overrides[chatId]) {
      return { ...base, ...this._overrides[chatId] };
    }
    return base;
  }

  /**
   * Update global parameters.
   * @param {object} updates - Partial params to update
   */
  updateGlobal(updates) {
    const validated = this._validate(updates);
    this._global = { ...this._global, ...validated };
    this._save();
    logger.info({ updates: validated }, '[Personality] Global profile updated.');
    eventBus.emit('personality:updated', { scope: 'global', params: validated });
  }

  /**
   * Update per-chat override parameters.
   * @param {string} chatId
   * @param {object} updates
   */
  updateChat(chatId, updates) {
    const validated = this._validate(updates);
    this._overrides[chatId] = { ...(this._overrides[chatId] || {}), ...validated };
    this._save();
    logger.info({ chatId, updates: validated }, '[Personality] Chat profile updated.');
    eventBus.emit('personality:updated', { scope: chatId, params: validated });
  }

  /**
   * Reset a chat override (fall back to global).
   * @param {string} chatId
   */
  resetChat(chatId) {
    delete this._overrides[chatId];
    this._save();
    logger.info({ chatId }, '[Personality] Chat override reset.');
    eventBus.emit('personality:updated', { scope: chatId, params: null });
  }

  /**
   * Reset global to defaults.
   */
  resetGlobal() {
    this._global        = { ...DEFAULT_PARAMS };
    this._overrides     = {};
    this._activeProfile = null;
    this._save();
    logger.info('[Personality] Personality reset to defaults.');
    eventBus.emit('personality:updated', { scope: 'global', params: DEFAULT_PARAMS });
  }

  // ── Named Profile Management ───────────────────────────────────────────────

  /**
   * Simpan kepribadian baru dengan nama.
   * Kalau nama sudah ada dan bukan builtin, overwrite.
   * @param {string} name
   * @param {string} desc  - Deskripsi singkat
   * @param {object} params
   * @returns {{ id, name, desc, params, builtin, createdAt }}
   */
  saveNamedProfile(name, desc, params) {
    const id = `custom_${name.toLowerCase().replace(/\s+/g, '_')}_${Date.now()}`;
    const profile = { id, name, desc, params, builtin: false, createdAt: Date.now() };
    this._namedProfiles.push(profile);
    this._save();
    logger.info({ name }, '[Personality] Named profile saved.');
    return profile;
  }

  /**
   * Hapus kepribadian custom berdasarkan nama (case-insensitive, partial match).
   * Built-in tidak bisa dihapus.
   * @returns {{ deleted: boolean, profile?: object, reason?: string }}
   */
  deleteNamedProfile(nameQuery) {
    const q = nameQuery.toLowerCase().trim();
    const idx = this._namedProfiles.findIndex(p =>
      !p.builtin && (p.name.toLowerCase() === q || p.name.toLowerCase().includes(q))
    );
    if (idx === -1) {
      // Cek apakah ada di builtin
      const isBuiltin = this._namedProfiles.some(p => p.builtin && p.name.toLowerCase().includes(q));
      return { deleted: false, reason: isBuiltin ? 'builtin' : 'not_found' };
    }
    const [deleted] = this._namedProfiles.splice(idx, 1);
    if (this._activeProfile === deleted.name) this._activeProfile = null;
    this._save();
    logger.info({ name: deleted.name }, '[Personality] Named profile deleted.');
    return { deleted: true, profile: deleted };
  }

  /**
   * Terapkan named profile ke global.
   * @returns {{ applied: boolean, profile?: object, reason?: string }}
   */
  applyNamedProfile(nameQuery) {
    const q = nameQuery.toLowerCase().trim();
    const profile = this._namedProfiles.find(p =>
      p.name.toLowerCase() === q || p.name.toLowerCase().includes(q)
    );
    if (!profile) return { applied: false, reason: 'not_found' };

    try {
      this._global        = { ...this._global, ...this._validate(profile.params) };
      this._activeProfile = profile.name;
      this._save();
      logger.info({ name: profile.name }, '[Personality] Named profile applied.');
      eventBus.emit('personality:updated', { scope: 'global', profile: profile.name, params: profile.params });
      return { applied: true, profile };
    } catch (err) {
      return { applied: false, reason: err.message };
    }
  }

  /**
   * Daftar semua named profiles.
   * @returns {{ builtin: object[], custom: object[] }}
   */
  listNamedProfiles() {
    return {
      builtin: this._namedProfiles.filter(p => p.builtin),
      custom:  this._namedProfiles.filter(p => !p.builtin),
    };
  }

  /** Nama profil yang sedang aktif (null jika default). */
  get activeProfileName() { return this._activeProfile; }

  /**
   * Terapkan params yang sudah di-parse dari deskripsi natural.
   * Tidak menyimpan ke named profiles — caller yang menentukan mau simpan atau tidak.
   */
  applyRawParams(params) {
    const validated = this._validate(params);
    this._global = { ...this._global, ...validated };
    this._save();
    eventBus.emit('personality:updated', { scope: 'global', params: validated });
    return validated;
  }

  /**
   * Terapkan preset ke global atau per-chat.
   * Preset adalah kumpulan parameter yang sudah dikurasi.
   *
   * @param {string} presetName  - Nama preset (lihat PRESETS)
   * @param {string} [chatId]    - null = global, chatId = override chat ini saja
   * @returns {{ name: string, desc: string, applied: object }}
   */
  applyPreset(presetName, chatId = null) {
    const key    = presetName.toLowerCase().trim();
    const preset = PRESETS[key];

    if (!preset) {
      throw new Error(
        `Preset "${presetName}" tidak ada.\n` +
        `Preset tersedia: ${Object.keys(PRESETS).join(', ')}`
      );
    }

    // Pisahkan _desc dari parameter aktual
    const { _desc, ...params } = preset;

    if (chatId) {
      this._overrides[chatId] = { ...(this._overrides[chatId] || {}), ...params };
      this._save();
      logger.info({ preset: key, chatId }, '[Personality] Preset applied to chat.');
      eventBus.emit('personality:updated', { scope: chatId, preset: key, params });
    } else {
      this._global = { ...this._global, ...params };
      this._save();
      logger.info({ preset: key }, '[Personality] Preset applied globally.');
      eventBus.emit('personality:updated', { scope: 'global', preset: key, params });
    }

    return { name: key, desc: _desc, applied: params };
  }

  /**
   * Daftar semua preset yang tersedia.
   * @returns {{ name: string, desc: string }[]}
   */
  listPresets() {
    return Object.entries(PRESETS).map(([name, p]) => ({
      name,
      desc: p._desc,
    }));
  }

  // ── Behavior Decision Helpers ──────────────────────────────────────────────

  /**
   * Decide whether the bot should respond to a message.
   *
   * @param {object} ctx
   * @param {string}  ctx.chatId
   * @param {boolean} ctx.isGroup
   * @param {boolean} ctx.isMentioned     - Nama bot disebut atau di-tag
   * @param {boolean} ctx.isReplyToBot    - User me-reply pesan bot sebelumnya
   * @param {boolean} ctx.isOwner
   * @param {string}  ctx.msgText
   * @returns {{ shouldReply: boolean, reason: string }}
   */
  shouldReply(ctx) {
    const p    = this.getBehaviorPolicy(ctx.chatId);
    const mode = p.auto_reply_mode;

    if (mode === 'off')    return { shouldReply: false, reason: 'mode=off' };
    if (mode === 'always') return { shouldReply: true,  reason: 'mode=always' };

    // ── DM (bukan grup) ──────────────────────────────────────────────────────
    if (!ctx.isGroup) {
      // Di DM, owner dan user biasa selalu dibalas (smart mode)
      return { shouldReply: true, reason: 'dm' };
    }

    // ── GRUP ─────────────────────────────────────────────────────────────────
    // Di grup, SEMUA orang (termasuk owner) harus secara eksplisit
    // memanggil, men-tag, atau me-reply bot supaya dibalas.
    // Tujuan: mencegah spam balasan ke semua pesan grup.

    // Langsung dibalas kalau dipanggil/ditag
    if (ctx.isMentioned)   return { shouldReply: true,  reason: 'group_mentioned' };

    // Langsung dibalas kalau me-reply pesan bot
    if (ctx.isReplyToBot)  return { shouldReply: true,  reason: 'group_reply_to_bot' };

    if (mode === 'mentions_only') {
      return { shouldReply: false, reason: 'group_not_mentioned' };
    }

    // Smart mode di grup: sesekali ikut nimbrung kalau konteks relevan
    // (sangat jarang — hanya kalau spontaneity_level tinggi)
    if (mode === 'smart') {
      const spontaneity = p.spontaneity_level;
      // spontaneity 1-10 → 2%-15% chance untuk nimbrung tanpa dipanggil
      const chance = spontaneity * 0.015;
      if (Math.random() < chance) {
        return { shouldReply: true, reason: 'group_spontaneous' };
      }
      return { shouldReply: false, reason: 'group_not_addressed' };
    }

    return { shouldReply: false, reason: 'group_default_no' };
  }

  /**
   * Decide response expression type.
   * @param {object} policy - Result of getBehaviorPolicy()
   * @returns {{ useEmoji: boolean, useSticker: boolean, useVoice: boolean }}
   */
  decideExpression(policy) {
    return {
      useEmoji:   this._rollChance(policy.emoji_rate),
      useSticker: this._rollChance(policy.sticker_rate),
      useVoice:   this._rollChance(policy.voice_rate),
    };
  }

  /**
   * Get the reply delay in ms based on reply_delay_style.
   */
  getReplyDelay(policy, textLength = 100) {
    switch (policy.reply_delay_style) {
      case 'instant': return 0;
      case 'slow':    return 3000 + Math.random() * 3000;
      case 'natural':
      default: {
        // Simulate human typing: ~50-80 ms per char, capped
        const base = Math.min(textLength * 60, 4000);
        return base + Math.random() * 1000;
      }
    }
  }

  // ── Validation ─────────────────────────────────────────────────────────────

  /**
   * Validate and sanitize param updates. Throws on invalid keys.
   */
  _validate(updates) {
    const valid = {};
    for (const [key, val] of Object.entries(updates)) {
      if (!(key in DEFAULT_PARAMS)) {
        throw new Error(`[Personality] Unknown parameter: "${key}"`);
      }
      if (PARAM_CONSTRAINTS[key]) {
        if (!PARAM_CONSTRAINTS[key].includes(val)) {
          throw new Error(
            `[Personality] Invalid value "${val}" for "${key}". ` +
            `Valid: ${PARAM_CONSTRAINTS[key].join(', ')}`
          );
        }
      } else if (NUMERIC_PARAMS.has(key)) {
        const num = parseInt(val, 10);
        if (isNaN(num) || num < 0 || num > 10) {
          throw new Error(`[Personality] "${key}" must be 1-10, got: ${val}`);
        }
        valid[key] = num;
        continue;
      }
      valid[key] = val;
    }
    return valid;
  }

  /**
   * Probabilistic roll. rate 0-10 → 0%-100% chance.
   */
  _rollChance(rate) {
    return Math.random() < (rate / 10);
  }

  // ── Diagnostics ────────────────────────────────────────────────────────────

  getProfileSummary(chatId = null) {
    return {
      global:   this._global,
      override: chatId ? (this._overrides[chatId] || null) : null,
      active:   this.getBehaviorPolicy(chatId),
    };
  }

  listParams() {
    return Object.keys(DEFAULT_PARAMS);
  }
}

// Singleton
const personalityEngine = new PersonalityEngine();
module.exports = personalityEngine;
