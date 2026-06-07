'use strict';

const NodeCache = require('node-cache');
const memoryEngine = require('./memoryEngine');
const logger       = require('../utils/logger');
const eventBus     = require('../core/eventBus');

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * ADAPTASI ENGINE  —  Pilar Ketiga
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Mengobservasi SEMUA pesan di semua chat (bukan hanya pesan ke bot),
 * membangun profil gaya bicara per-user dan budaya per-grup, lalu memberikan
 * hints ke Personality Engine dan PromptComposer supaya Nera bisa:
 *  - Mengenal nama setiap orang dari pushName atau pola percakapan
 *  - Menyesuaikan gaya bicara dengan kultur grup
 *  - Menirukan cara ngobrol orang tertentu kalau diminta
 *  - Belajar topik favorit grup
 *
 * TIDAK memanggil Ollama. Semua analisis pakai rule-based (cepat, ringan).
 * Ollama hanya dipakai kalau diminta secara eksplisit (misal: "tiru gaya Bayu").
 *
 * Hirarki: Adaptasi Engine TUNDUK ke Personality Engine.
 * Hints dari sini hanya SARAN, Personality Engine yang final.
 */

// ── Kata-kata untuk deteksi bahasa & formalitas ───────────────────────────────

const ID_WORDS   = new Set(['yang','dan','di','ke','itu','ini','dengan','untuk','tidak','bisa','ada','gue','lu','aku','kamu','iya','nggak','udah','lagi','dong','sih','nih','deh','mah','banget','emang','tapi','atau','jadi','dari','pada','sudah','belum','kalau','gimana','kenapa','siapa','mana','sana','sini','gitu','gini','dulu','terus','cuma','aja','sama','kan','tuh','kok','lho','ya','yuk','woi','bro','cuy','ges','anjir','wkwk','haha','lol']);
const EN_WORDS   = new Set(['the','is','are','was','were','have','has','will','would','can','could','that','this','with','for','and','but','not','what','how','why','who','when','where','yeah','okay','ok','lol','omg','btw','tbh']);
const FORMAL_ID  = new Set(['saya','anda','mohon','tolong','terima kasih','silakan','beliau','mereka','kami','kita']);
const INFORMAL_ID= new Set(['gue','gw','lu','lo','elo','lo','bro','cuy','ges','bang','kak','njir','anjir','wkwk','btw','fyi','otw','gapapa','gapapa','ntar','bentar','mending','kaga','kagak']);

// ── AdaptasiEngine ────────────────────────────────────────────────────────────

class AdaptasiEngine {
  constructor() {
    // Short-term: profil aktif per user (key = userJid)
    this._userCache  = new NodeCache({ stdTTL: 7200, checkperiod: 300 });
    // Short-term: kultur chat (key = chatId)
    this._chatCache  = new NodeCache({ stdTTL: 7200, checkperiod: 300 });
    // Hitung pesan per user supaya tahu kapan perlu persist ke DB
    this._msgCount   = {};
  }

  // ── Observe: dipanggil untuk SEMUA pesan masuk ───────────────────────────────

  /**
   * Rekam satu pesan untuk observasi.
   * Dipanggil dari messageHandler SEBELUM shouldReply check,
   * supaya semua pesan — termasuk yang tidak dibalas bot — tetap dipelajari.
   *
   * @param {string} chatId
   * @param {string} senderJid
   * @param {string} text
   * @param {string} [pushName]   - Nama dari profil WA
   * @param {boolean} [isGroup]
   */
  observe(chatId, senderJid, text, pushName, isGroup = false) {
    if (!text || !senderJid) return;

    // Analisis teks
    const analysis = this._analyzeText(text);

    // Update user profile di cache
    this._updateUserProfile(senderJid, chatId, analysis, pushName, text);

    // Update chat culture di cache
    if (isGroup) this._updateChatCulture(chatId, analysis, senderJid);

    // Persist ke long-term memory setiap 10 pesan per user per chat
    const countKey = `${chatId}:${senderJid}`;
    this._msgCount[countKey] = (this._msgCount[countKey] || 0) + 1;
    if (this._msgCount[countKey] % 10 === 0) {
      this._persistUserProfile(senderJid, chatId, pushName);
    }
  }

  // ── Queries ───────────────────────────────────────────────────────────────────

  /**
   * Nama terbaik yang diketahui untuk seorang user.
   * Prioritas: nama tersimpan di DB > pushName > potongan JID
   */
  getBestName(userJid, pushName = null) {
    // Cek cache dulu
    const cached = this._userCache.get(userJid);
    if (cached?.name) return cached.name;

    // Cek long-term memory
    const fact = memoryEngine.getFact(userJid, 'best_name');
    if (fact?.value) return fact.value;

    // Fallback ke pushName
    if (pushName && pushName.length > 0) return pushName;

    // Last resort: nomor dari JID
    return userJid.split('@')[0].replace(/\d{5,}/, m => m.slice(0, 4) + '...');
  }

  /**
   * Profil gaya bicara seorang user.
   * @returns {{ name, language, formality, emojiUsage, slangLevel, topics, msgCount }}
   */
  getUserStyle(userJid, chatId) {
    const cacheKey = `${userJid}:${chatId}`;
    const cached   = this._userCache.get(cacheKey);
    if (cached) return cached;

    // Load dari long-term memory
    const name     = memoryEngine.getFact(userJid, 'best_name')?.value || null;
    const language = memoryEngine.getFact(userJid, 'style_language')?.value || 'id';
    const formality= memoryEngine.getFact(userJid, 'style_formality')?.value || 'neutral';
    const emoji    = memoryEngine.getFact(userJid, 'style_emoji')?.value || 'medium';
    const slang    = parseInt(memoryEngine.getFact(userJid, 'style_slang')?.value || '5', 10);

    return { name, language, formality, emojiUsage: emoji, slangLevel: slang, topics: [], msgCount: 0 };
  }

  /**
   * Budaya/gaya dominan di sebuah grup.
   * @returns {{ language, formality, emojiUsage, topics, activeCount }}
   */
  getChatCulture(chatId) {
    const cached = this._chatCache.get(chatId);
    if (cached) return cached;

    const language = memoryEngine.getFact(chatId, 'culture_language')?.value || 'id';
    const formality= memoryEngine.getFact(chatId, 'culture_formality')?.value || 'casual';
    const emoji    = memoryEngine.getFact(chatId, 'culture_emoji')?.value || 'medium';

    return { language, formality, emojiUsage: emoji, topics: [], activeCount: 0 };
  }

  /**
   * Context hints untuk dipakai PromptComposer.
   * Menggabungkan user style + chat culture menjadi instruksi konkret.
   *
   * @returns {{ senderName, styleNote, cultureNote }}
   */
  getContextHints(chatId, senderJid, pushName, isGroup) {
    const name    = this.getBestName(senderJid, pushName);
    const uStyle  = this.getUserStyle(senderJid, chatId);
    const culture = isGroup ? this.getChatCulture(chatId) : null;

    const notes = [];

    // Gaya user ini
    if (uStyle.formality === 'informal') {
      notes.push('Orang ini ngobrol kasual/informal');
    } else if (uStyle.formality === 'formal') {
      notes.push('Orang ini ngobrol formal');
    }
    if (uStyle.emojiUsage === 'high') notes.push('Sering pakai emoji');

    // Kultur grup
    if (culture) {
      if (culture.formality === 'casual') notes.push('Grup ini santai dan kasual');
      if (culture.language === 'mixed')   notes.push('Grup ini campur bahasa');
    }

    return {
      senderName: name,
      styleNote:  notes.join('. '),
      cultureNote: culture ? `Budaya grup: ${culture.formality}, bahasa: ${culture.language}` : null,
    };
  }

  // ── Analysis (rule-based, tanpa AI) ──────────────────────────────────────────

  _analyzeText(text) {
    const lower = text.toLowerCase();
    const words = lower.split(/\s+/);

    // Language
    let idCount = 0, enCount = 0;
    for (const w of words) {
      if (ID_WORDS.has(w)) idCount++;
      if (EN_WORDS.has(w)) enCount++;
    }
    const language = idCount > enCount ? 'id' : enCount > idCount ? 'en' : 'mixed';

    // Formality
    let formalCount = 0, informalCount = 0;
    for (const w of FORMAL_ID)   { if (lower.includes(w)) formalCount++;   }
    for (const w of INFORMAL_ID) { if (lower.includes(w)) informalCount++; }
    const formality = formalCount > informalCount ? 'formal'
      : informalCount > formalCount ? 'informal' : 'neutral';

    // Emoji
    const emojiCount = (text.match(/[\p{Emoji}]/gu) || []).length;
    const emojiUsage = emojiCount === 0 ? 'none' : emojiCount <= 2 ? 'low' : emojiCount <= 5 ? 'medium' : 'high';

    // Slang (0-10 scale)
    const slangHits = words.filter(w => INFORMAL_ID.has(w)).length;
    const slangLevel = Math.min(10, Math.round((slangHits / Math.max(words.length, 1)) * 30));

    // Length
    const msgLength = text.length < 20 ? 'short' : text.length < 100 ? 'medium' : 'long';

    // Simple name detection (self-intro)
    const nameMatch = text.match(/(?:(?:nama\s+(?:gue|aku|saya|ku)(?:\s+tuh)?\s+)|(?:(?:gue|aku|saya)\s+(?:namanya\s+)?)|(?:panggil\s+(?:aja\s+)?(?:gue\s+)?))([A-Za-zÀ-ÖØ-öø-ÿ]{2,20})/i)
      || text.match(/(?:call\s+me\s+|my\s+name(?:\s+is)?\s+)([A-Za-z]{2,20})/i);
    const detectedName = nameMatch ? nameMatch[1] : null;

    return { language, formality, emojiUsage, slangLevel, msgLength, detectedName };
  }

  // ── Update Caches ─────────────────────────────────────────────────────────────

  _updateUserProfile(userJid, chatId, analysis, pushName, text) {
    const cacheKey = `${userJid}:${chatId}`;
    const existing = this._userCache.get(cacheKey) || {
      name: null, language: 'id', formality: 'neutral',
      emojiUsage: 'medium', slangLevel: 5, msgCount: 0,
      formalVotes: 0, informalVotes: 0, idVotes: 0, enVotes: 0,
    };

    existing.msgCount++;

    // Running tally untuk rata-rata yang akurat
    if (analysis.formality === 'formal')   existing.formalVotes++;
    if (analysis.formality === 'informal') existing.informalVotes++;
    if (analysis.language === 'id')        existing.idVotes++;
    if (analysis.language === 'en')        existing.enVotes++;

    // Hitung dari tally
    existing.formality = existing.formalVotes > existing.informalVotes ? 'formal'
      : existing.informalVotes > existing.formalVotes * 1.5 ? 'informal' : 'neutral';
    existing.language  = existing.idVotes > existing.enVotes ? 'id'
      : existing.enVotes > existing.idVotes ? 'en' : 'mixed';

    // Emoji: running average
    const emojiScore = { none: 0, low: 3, medium: 6, high: 9 };
    const prevScore  = emojiScore[existing.emojiUsage] ?? 3;
    const newScore   = emojiScore[analysis.emojiUsage] ?? 3;
    const avgScore   = (prevScore * (existing.msgCount - 1) + newScore) / existing.msgCount;
    existing.emojiUsage = avgScore < 1.5 ? 'none' : avgScore < 4.5 ? 'low' : avgScore < 7.5 ? 'medium' : 'high';

    // Slang
    existing.slangLevel = Math.round((existing.slangLevel * (existing.msgCount - 1) + analysis.slangLevel) / existing.msgCount);

    // Nama
    if (!existing.name && pushName) existing.name = pushName;
    if (analysis.detectedName && !existing.name) existing.name = analysis.detectedName;

    this._userCache.set(cacheKey, existing);

    // Juga update cache nama utama (bukan per-chat)
    if (existing.name) {
      const globalProfile = this._userCache.get(userJid) || {};
      globalProfile.name = existing.name;
      this._userCache.set(userJid, globalProfile);
    }
  }

  _updateChatCulture(chatId, analysis, senderJid) {
    const existing = this._chatCache.get(chatId) || {
      language: 'id', formality: 'casual', emojiUsage: 'medium',
      msgCount: 0, idVotes: 0, enVotes: 0, formalVotes: 0, informalVotes: 0,
      activeUsers: new Set(),
    };

    existing.msgCount++;
    existing.activeUsers.add(senderJid);

    if (analysis.language === 'id') existing.idVotes++;
    if (analysis.language === 'en') existing.enVotes++;
    if (analysis.formality === 'formal')   existing.formalVotes++;
    if (analysis.formality === 'informal') existing.informalVotes++;

    existing.language  = existing.idVotes > existing.enVotes * 1.5 ? 'id'
      : existing.enVotes > existing.idVotes * 1.5 ? 'en' : 'mixed';
    existing.formality = existing.informalVotes > existing.formalVotes ? 'casual' : 'neutral';
    existing.activeCount = existing.activeUsers.size;

    this._chatCache.set(chatId, existing);
  }

  // ── Persist to long-term memory ───────────────────────────────────────────────

  _persistUserProfile(userJid, chatId, pushName) {
    try {
      const cacheKey = `${userJid}:${chatId}`;
      const profile  = this._userCache.get(cacheKey);
      if (!profile) return;

      if (profile.name) {
        memoryEngine.setFact(userJid, 'best_name', profile.name, { source: 'adaptation', confidence: 0.9 });
      }
      memoryEngine.setFact(userJid, 'style_language', profile.language,    { source: 'adaptation' });
      memoryEngine.setFact(userJid, 'style_formality', profile.formality,   { source: 'adaptation' });
      memoryEngine.setFact(userJid, 'style_emoji',     profile.emojiUsage,  { source: 'adaptation' });
      memoryEngine.setFact(userJid, 'style_slang',     String(profile.slangLevel), { source: 'adaptation' });

      logger.debug(`[Adaptasi] Profil ${userJid.substring(0,10)}... dipersist`);
    } catch (err) {
      logger.debug({ err }, '[Adaptasi] Persist error (non-fatal)');
    }
  }

  /**
   * Paksa persist semua cache sekarang (dipanggil saat shutdown atau interval).
   */
  flushAll() {
    const keys = this._userCache.keys();
    for (const key of keys) {
      if (key.includes(':')) {
        const [userJid, chatId] = key.split(':');
        this._persistUserProfile(userJid, chatId);
      }
    }
    logger.info(`[Adaptasi] Flush selesai: ${keys.length} profil`);
  }
}

// Singleton
const adaptasiEngine = new AdaptasiEngine();
module.exports = adaptasiEngine;
