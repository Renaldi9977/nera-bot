'use strict';

const config            = require('../config');
const logger            = require('../utils/logger');
const eventBus          = require('./eventBus');
const ownerAuth         = require('./ownerAuth');
const ollamaClient      = require('./ollamaClient');
const promptComposer    = require('./promptComposer');
const personalityEngine = require('../engines/personalityEngine');
const memoryEngine      = require('../engines/memoryEngine');
const intentParser      = require('./intentParser');
const searchEngine      = require('../features/searchEngine');
const adaptasiEngine    = require('../engines/adaptasiEngine');
const { normalizeJid, isGroup, isStatus } = require('../utils/jidUtils');

/**
 * MessageHandler
 *
 * Central routing layer for all incoming WhatsApp messages.
 *
 * Pipeline for each message:
 *  1. Normalize + extract metadata
 *  2. Filter irrelevant messages (status, self, etc.)
 *  3. Memory: touch user/chat profiles, push to short-term
 *  4. Personality: evaluate shouldReply policy
 *  5. Detect and dispatch commands (/command)
 *  6. If not command: route to AI pipeline
 *  7. Write outcome to memory behavioral log
 */
class MessageHandler {
  constructor() {
    this._sock = null;
  }

  bindSocket(sock) {
    this._sock = sock;
  }

  /**
   * Main entry point for all incoming messages.
   * Called by connection.js on messages.upsert.
   *
   * @param {{ messages: import('@whiskeysockets/baileys').WAMessage[], type: string }} upsert
   */
  async handle(upsert) {
    if (upsert.type !== 'notify') return;

    for (const msg of upsert.messages) {
      try {
        await this._processMessage(msg);
      } catch (err) {
        logger.error({ err, msgKey: msg.key }, '[Handler] Unhandled error processing message.');
        memoryEngine.logEvent({
          type:     'error',
          chatJid:  msg.key?.remoteJid,
          content:  err.message,
          metadata: { source: 'message_handler', stack: err.stack?.substring(0, 200) },
        });
      }
    }
  }

  async _processMessage(msg) {
    // ── 1. Extract metadata ────────────────────────────────────────────────
    const rawJid    = msg.key?.remoteJid || '';
    const chatId    = normalizeJid(rawJid);
    const senderJid = normalizeJid(
      msg.key?.fromMe
        ? config.identity.botJidRaw
        : (msg.key?.participant || rawJid)
    );

    // Extract text from various message types
    const msgText = this._extractText(msg);

    // ── 2. Filter ──────────────────────────────────────────────────────────
    if (!chatId || isStatus(chatId))          return;  // skip status broadcast
    if (msg.key?.fromMe)                      return;  // skip own messages
    if (!msgText && !this._hasMedia(msg))     return;  // skip empty messages

    const group    = isGroup(chatId);
    const isOwner  = ownerAuth.isOwner(senderJid);
    const pushName = msg.pushName || null;

    // ── Deteksi apakah user me-reply pesan bot ─────────────────────────────
    const replyCtx    = msg.message?.extendedTextMessage?.contextInfo
                     || msg.message?.imageMessage?.contextInfo
                     || msg.message?.videoMessage?.contextInfo
                     || null;
    const isReplyToBot = replyCtx?.participant
      ? normalizeJid(replyCtx.participant) === normalizeJid(config.identity.botJidRaw)
      : replyCtx?.stanzaId && !replyCtx?.participant; // DM reply tanpa participant

    // ── Deteksi mention nama bot ───────────────────────────────────────────
    const botNameLower = config.identity.botName.toLowerCase();
    const botJidNorm   = normalizeJid(config.identity.botJidRaw);
    const mentionedJids = replyCtx?.mentionedJid || [];
    const isMentioned   = !!(
      msgText?.toLowerCase().includes(botNameLower) ||
      mentionedJids.some(jid => normalizeJid(jid) === botJidNorm)
    );

    logger.info(
      `[Nera] 📨 Pesan dari ${isOwner ? '👑 ' : ''}${pushName || senderJid.split('@')[0]} ` +
      `${group ? '(grup)' : '(DM)'}` +
      `${isMentioned ? ' 📣' : ''}${isReplyToBot ? ' ↩️' : ''}` +
      `${msgText ? ` — "${msgText.substring(0, 40)}${msgText.length > 40 ? '…' : ''}"` : ' [media]'}`
    );

    // ── 3. Adaptasi Engine: observasi SEMUA pesan (tidak hanya yang dibalas) ─
    if (msgText) {
      adaptasiEngine.observe(chatId, senderJid, msgText, pushName, group);
    }

    // ── Memory: touch profiles, log event ─────────────────────────────────
    memoryEngine.touchUserProfile(senderJid, { display_name: pushName });
    memoryEngine.touchChatProfile(chatId, group ? 'group' : 'dm');

    if (msgText) {
      memoryEngine.pushShortTerm(chatId, {
        role:    'user',
        content: msgText,
        sender:  senderJid,
        ts:      Date.now(),
      });
    }

    memoryEngine.logEvent({
      type:    'message',
      chatJid: chatId,
      userJid: senderJid,
      content: msgText?.substring(0, 200),
      metadata: { isGroup: group, isOwner, pushName, hasMedia: this._hasMedia(msg) },
    });

    // Emit to event bus
    eventBus.emit('message:incoming', {
      msg, chatId, sender: senderJid, isGroup: group, isOwner, text: msgText,
    });

    // ── 4. Personality: should we reply? ──────────────────────────────────
    const { shouldReply, reason } = personalityEngine.shouldReply({
      chatId, isGroup: group, isMentioned, isReplyToBot, isOwner, msgText,
    });

    if (!shouldReply) {
      logger.debug({ reason }, '[Handler] Skipping reply per personality policy.');
      return;
    }

    // ── 5. Command detection ───────────────────────────────────────────────
    if (msgText?.startsWith('/')) {
      await this._handleCommand(msg, chatId, senderJid, isOwner, msgText);
      return;
    }

    // ── 6. AI pipeline ────────────────────────────────────────────────────
    if (!ollamaClient.ready) {
      logger.warn('[Handler] Ollama not ready, skipping AI reply.');
      return;
    }

    if (!msgText) return;

    // ── 6a. Intent check: apakah ini permintaan ubah kepribadian? ─────────
    // Dilakukan sebelum AI reply normal.
    // Kalau iya, terapkan perubahan dan balas natural — tidak perlu AI reply biasa.
    try {
      const policy = personalityEngine.getBehaviorPolicy(chatId);
      const intent = await intentParser.detect(msgText, policy.default_language);

      if (intent.isPersonalityChange && Object.keys(intent.changes).length > 0) {
        // Terapkan ke global (owner) atau per-chat (user biasa)
        const scope = isOwner ? null : chatId;
        if (scope === null) {
          personalityEngine.updateGlobal(intent.changes);
        } else {
          personalityEngine.updateChat(chatId, intent.changes);
        }

        // Balas dengan konfirmasi natural dari Ollama
        await this._sock.sendPresenceUpdate('composing', chatId);
        const delay = personalityEngine.getReplyDelay(policy, intent.naturalReply.length);
        if (delay > 0) await this._sleep(delay);
        await this._sock.sendPresenceUpdate('available', chatId);
        await this._sock.sendMessage(chatId, { text: intent.naturalReply }, { quoted: msg });

        // Log ke memory
        memoryEngine.logEvent({
          type:    'decision',
          chatJid: chatId,
          userJid: senderJid,
          content: msgText.substring(0, 200),
          metadata: {
            feature:  'intent_personality_change',
            changes:  intent.changes,
            isOwner,
            scope:    isOwner ? 'global' : 'chat',
          },
        });

        logger.info({ changes: intent.changes }, '[Handler] Natural personality change applied.');
        return;
      }
    } catch (err) {
      logger.debug({ err }, '[Handler] Intent check error (non-fatal), continuing to AI reply.');
    }

    // ── 6b. Intent check: apakah ini permintaan pencarian? ────────────────
    // Cek keyword pencarian secara natural sebelum lanjut ke AI biasa.
    try {
      const searchQuery = this._detectSearchIntent(msgText);
      if (searchQuery) {
        logger.info(`[Nera] 🔍 Search intent terdeteksi → "${searchQuery}"`);
        await this._handleSearch(msg, chatId, senderJid, isOwner, searchQuery);
        return;
      }
    } catch (err) {
      logger.debug({ err }, '[Handler] Search intent check error (non-fatal).');
    }

    // ── 6c. AI reply normal ───────────────────────────────────────────────
    await this._handleAIReply(msg, chatId, senderJid, isOwner, msgText);
  } // ← closes _processMessage

  // ── AI Reply ───────────────────────────────────────────────────────────────

  async _handleAIReply(msg, chatId, senderJid, isOwner, userText) {
    const policy = personalityEngine.getBehaviorPolicy(chatId);
    const group  = isGroup(chatId);

    // Ambil hints dari Adaptasi Engine
    const hints = adaptasiEngine.getContextHints(chatId, senderJid, msg.pushName, group);

    await this._sock.sendPresenceUpdate('composing', chatId);

    let aiResponse;
    try {
      const { messages, options } = promptComposer.build({
        chatId, userId: senderJid, userText, isOwner, adaptHints: hints,
      });
      aiResponse = await ollamaClient.chat(messages, options);
    } catch (err) {
      logger.error({ err }, '[Handler] Ollama chat failed.');
      await this._sock.sendPresenceUpdate('available', chatId);
      memoryEngine.logEvent({ type: 'error', chatJid: chatId, userJid: senderJid, content: err.message, metadata: { source: 'ollama_chat' } });
      return;
    }

    const delay = personalityEngine.getReplyDelay(policy, aiResponse.length);
    if (delay > 0) await this._sleep(delay);
    await this._sock.sendPresenceUpdate('available', chatId);

    // ── Reply style variatif ────────────────────────────────────────────────
    // Grup: lebih sering quote supaya jelas balas siapa
    // DM: lebih sering plain supaya terasa natural
    const baseChance = group ? 0.60 : 0.30;
    const formalBonus = (policy.formality_level - 5) * 0.03;
    const useQuote = Math.random() < Math.max(0.1, Math.min(0.9, baseChance + formalBonus));

    const sentMsg = await this._sock.sendMessage(
      chatId, { text: aiResponse },
      useQuote ? { quoted: msg } : {}
    );

    memoryEngine.pushShortTerm(chatId, { role: 'assistant', content: aiResponse, ts: Date.now() });
    memoryEngine.logEvent({
      type: 'reply', chatJid: chatId, userJid: senderJid,
      content: aiResponse.substring(0, 200),
      metadata: { feature: 'ai_chat', model: ollamaClient.model, quoted: useQuote },
    });

    eventBus.emit('message:outgoing', { chatId, content: aiResponse, msgId: sentMsg?.key?.id });
    logger.info(`[Nera] ✉️  Terkirim — AI reply (${aiResponse.length} chars) ${useQuote ? '↩️' : '📩'}`);
  }

  // ── Command Dispatch ───────────────────────────────────────────────────────

  async _handleCommand(msg, chatId, senderJid, isOwner, text) {
    const parts   = text.trim().split(/\s+/);
    const command = parts[0].toLowerCase();
    const args    = parts.slice(1);

    logger.info({ command, args, isOwner }, '[Handler] Command received.');

    eventBus.emit('command:received', { command, args, sender: senderJid, chatId, isOwner });

    memoryEngine.logEvent({
      type:    'command',
      chatJid: chatId,
      userJid: senderJid,
      content: text.substring(0, 200),
      metadata: { command, args, isOwner },
    });

    try {
      switch (command) {
        case '/ping':
          await this._reply(msg, chatId, `🏓 Pong! Nera aktif.\nOllama: ${ollamaClient.model || 'tidak aktif'}`);
          break;

        case '/status':
          await this._cmdStatus(msg, chatId, isOwner);
          break;

        case '/kepribadian':
          await this._cmdKepribadian(msg, chatId, senderJid, args, isOwner);
          break;

        case '/hapus':
          await this._cmdHapus(msg, chatId, senderJid, args, isOwner);
          break;

        case '/ingat':
          await this._cmdIngat(msg, chatId, senderJid, args, isOwner);
          break;

        case '/lupa':
          await this._cmdLupa(msg, chatId, senderJid, args, isOwner);
          break;

        case '/reset':
          await this._cmdReset(msg, chatId, senderJid, isOwner);
          break;

        case '/cari':
        case '/search':
          await this._cmdSearch(msg, chatId, senderJid, isOwner, args);
          break;

        case '/memory':
          if (!isOwner) { await this._reply(msg, chatId, '⛔ Command ini khusus owner.'); return; }
          await this._cmdMemoryStats(msg, chatId);
          break;

        case '/help':
          await this._cmdHelp(msg, chatId, isOwner);
          break;

        default:
          await this._reply(msg, chatId, `❓ Command *${command}* tidak dikenal. Ketik */help* untuk daftar command.`);
      }
    } catch (err) {
      logger.error({ err, command }, '[Handler] Command error.');
      await this._reply(msg, chatId, `⚠️ Terjadi kesalahan saat menjalankan command: ${err.message}`);
    }
  }

  // ── Individual Commands ────────────────────────────────────────────────────

  async _cmdStatus(msg, chatId, isOwner) {
    const memStats    = memoryEngine.getStats();
    const queueStatus = ollamaClient.queueStatus();
    const policy      = personalityEngine.getBehaviorPolicy(chatId);

    let text = `*Status Nera* 🤖\n\n`;
    text += `📡 WhatsApp: Terhubung\n`;
    text += `🧠 Model: ${ollamaClient.model || '–'}\n`;
    text += `📬 Queue AI: ${queueStatus.size} antri, ${queueStatus.pending} proses\n`;
    text += `💬 Bahasa: ${policy.default_language.toUpperCase()}\n`;
    text += `🎭 Mode reply: ${policy.auto_reply_mode}\n`;

    if (isOwner) {
      text += `\n*Memory:*\n`;
      text += `• Facts: ${memStats.facts}\n`;
      text += `• Users: ${memStats.users}\n`;
      text += `• Events: ${memStats.events}\n`;
      text += `• Active contexts: ${memStats.stm_keys}\n`;
    }

    await this._reply(msg, chatId, text);
  }

  // ── /kepribadian ───────────────────────────────────────────────────────────

  async _cmdKepribadian(msg, chatId, senderJid, args, isOwner) {
    const pe = personalityEngine;

    // Tidak ada argumen → tampilkan daftar kepribadian
    if (args.length === 0) {
      await this._showPersonalityList(msg, chatId, pe);
      return;
    }

    // /kepribadian reset → reset ke default
    if (args[0].toLowerCase() === 'reset') {
      if (!isOwner) { await this._reply(msg, chatId, '⛔ Reset kepribadian hanya untuk owner.'); return; }
      pe.resetGlobal();
      await this._reply(msg, chatId, '✅ Kepribadian Nera direset ke default.');
      return;
    }

    // /kepribadian <nama profil dari list> → terapkan profil yang sudah ada
    const query = args.join(' ').trim();
    const tryApply = pe.applyNamedProfile(query);
    if (tryApply.applied) {
      const p = tryApply.profile;
      await this._reply(msg, chatId, `✅ Kepribadian *${p.name}* aktif sekarang.\n_${p.desc}_`);
      return;
    }

    // /kepribadian <deskripsi natural> → buat kepribadian baru via AI
    if (!isOwner) {
      await this._reply(msg, chatId, '⛔ Membuat kepribadian baru hanya untuk owner.');
      return;
    }

    await this._applyNaturalPersonality(msg, chatId, query, pe);
  }

  /**
   * Tampilkan daftar semua kepribadian tersimpan
   */
  async _showPersonalityList(msg, chatId, pe) {
    const { builtin, custom } = pe.listNamedProfiles();
    const active = pe.activeProfileName;

    let text = `*Kepribadian Nera* 🎭\n`;
    text += active
      ? `Aktif: *${active}*\n`
      : `Aktif: default\n`;
    text += '\n';

    if (builtin.length) {
      text += `*Bawaan:*\n`;
      for (const p of builtin) {
        const mark = p.name === active ? ' ✓' : '';
        text += `• *${p.name}*${mark} — ${p.desc}\n`;
      }
      text += '\n';
    }

    if (custom.length) {
      text += `*Custom:*\n`;
      for (const p of custom) {
        const mark = p.name === active ? ' ✓' : '';
        text += `• *${p.name}*${mark} — ${p.desc}\n`;
      }
      text += '\n';
    } else {
      text += `_Belum ada kepribadian custom._\n\n`;
    }

    text += `Cara pakai:\n`;
    text += `• */kepribadian Elegan* — pakai kepribadian yang sudah ada\n`;
    text += `• */kepribadian [deskripsi]* — buat dari deskripsi natural\n`;
    text += `• */hapus kepribadian [nama]* — hapus kepribadian custom\n`;
    text += `• */kepribadian reset* — kembali ke default`;

    await this._reply(msg, chatId, text);
  }

  /**
   * Buat kepribadian baru dari deskripsi natural via Ollama,
   * terapkan ke global, dan simpan ke daftar.
   */
  async _applyNaturalPersonality(msg, chatId, description, pe) {
    await this._sock.sendPresenceUpdate('composing', chatId);
    await this._reply(msg, chatId, `🤔 Sebentar, aku pahami dulu kepribadian yang kamu mau...`);

    if (!ollamaClient.ready) {
      await this._reply(msg, chatId, '⚠️ AI tidak aktif. Tidak bisa memproses deskripsi kepribadian.');
      return;
    }

    let parsed;
    try {
      parsed = await this._buildPersonalityFromDesc(description);
    } catch (err) {
      logger.warn({ err }, '[Handler] Personality parse error');
      await this._reply(msg, chatId, `⚠️ Tidak bisa memahami deskripsi kepribadian: ${err.message}`);
      return;
    }

    // Terapkan params ke global
    let applied;
    try {
      applied = pe.applyRawParams(parsed.params);
    } catch (err) {
      await this._reply(msg, chatId, `⚠️ Parameter tidak valid: ${err.message}`);
      return;
    }

    // Simpan ke daftar named profiles
    const profile = pe.saveNamedProfile(parsed.name, description.substring(0, 80), applied);
    pe._activeProfile = profile.name;
    pe._save();

    // Konfirmasi
    let text = `✅ Kepribadian *${profile.name}* berhasil dibuat dan aktif!\n\n`;
    text += `_${description}_\n\n`;
    text += `*Parameter yang diterapkan:*\n`;
    const important = ['formality_level','humor_level','verbosity_level','emoji_rate','default_language','slang_level','conflict_style'];
    for (const k of important) {
      if (applied[k] !== undefined) text += `• ${k}: *${applied[k]}*\n`;
    }
    const extraCount = Object.keys(applied).length - important.filter(k => applied[k] !== undefined).length;
    if (extraCount > 0) text += `• ...dan ${extraCount} parameter lainnya\n`;

    await this._sock.sendPresenceUpdate('available', chatId);
    await this._reply(msg, chatId, text);

    memoryEngine.logEvent({
      type: 'decision', chatJid: chatId, userJid: null,
      content: description,
      metadata: { feature: 'personality_natural', profileName: profile.name, paramCount: Object.keys(applied).length },
    });
  }

  /**
   * Gunakan Ollama untuk terjemahkan deskripsi natural → parameter kepribadian + nama.
   */
  async _buildPersonalityFromDesc(description) {
    const prompt =
`Kamu adalah sistem konfigurasi kepribadian bot WhatsApp bernama Nera.
Tugasmu: ubah deskripsi kepribadian dari user menjadi parameter sistem.
Return JSON SAJA, tidak ada teks lain.

Format:
{
  "name": "nama singkat 2-4 kata (kapital setiap kata)",
  "params": { "nama_param": nilai }
}

Deskripsi: "${description}"

PARAMETER YANG TERSEDIA:
Angka 0-10:
- verbosity_level: panjang jawaban (1=singkat, 10=panjang)
- formality_level: formalitas (1=kasual, 10=formal)
- humor_level: humor (1=serius, 10=lucu)
- sarcasm_level: sarkasme (0=tidak ada, 10=tinggi)
- slang_level: bahasa gaul (1=baku, 10=sangat gaul)
- politeness_level: kesopanan (1=blunt, 10=sangat sopan)
- emoji_rate: emoji (0=tidak pernah, 10=selalu)
- sticker_rate: stiker (0=tidak pernah, 10=sering)
- ask_back_threshold: kapan tanya balik (1=tidak pernah, 10=selalu)
- silence_threshold: selektivitas balas (1=balas semua, 10=sangat selektif)
- confirmation_bias_guard: kritis (1=selalu setuju, 10=berani koreksi)
- spontaneity_level: kirim tanpa ditanya (1=tidak pernah, 10=sering)
- risk_tolerance: berani/provokatif (1=aman, 10=provokatif)

String:
- default_language: "id" | "en" | "mixed"
- auto_reply_mode: "always" | "smart" | "mentions_only" | "off"
- detail_strategy: "minimal" | "adaptive" | "comprehensive"
- reply_delay_style: "instant" | "natural" | "slow"
- conflict_style: "avoidant" | "diplomatic" | "assertive" | "direct"

ATURAN:
- Sertakan HANYA parameter yang relevan dengan deskripsi (minimum 4)
- Nama harus mencerminkan deskripsi, bukan kata generik
- Kalau deskripsi ambigu, prioritaskan formality, humor, verbosity, emoji`;

    const raw = await ollamaClient.chat(
      [{ role: 'user', content: prompt }],
      { options: { temperature: 0.3, num_predict: 500 } }
    );

    const clean  = raw.replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(clean);

    if (!parsed.name || !parsed.params || Object.keys(parsed.params).length < 2) {
      throw new Error('Respons AI tidak lengkap');
    }

    return parsed;
  }

  // ── /hapus ─────────────────────────────────────────────────────────────────

  async _cmdHapus(msg, chatId, senderJid, args, isOwner) {
    // /hapus kepribadian <nama>
    if (!args[0] || args[0].toLowerCase() !== 'kepribadian') {
      await this._reply(msg, chatId,
        `Penggunaan:\n• */hapus kepribadian [nama]* — hapus kepribadian custom dari daftar`
      );
      return;
    }

    if (!isOwner) {
      await this._reply(msg, chatId, '⛔ Hapus kepribadian hanya untuk owner.');
      return;
    }

    const name = args.slice(1).join(' ').trim();
    if (!name) {
      await this._reply(msg, chatId,
        `Ketik nama kepribadian yang mau dihapus.\nContoh: */hapus kepribadian Kocak Gila*\n\nKetik */kepribadian* untuk lihat daftar.`
      );
      return;
    }

    const result = personalityEngine.deleteNamedProfile(name);

    if (result.deleted) {
      await this._reply(msg, chatId, `🗑️ Kepribadian *${result.profile.name}* berhasil dihapus.`);
    } else if (result.reason === 'builtin') {
      await this._reply(msg, chatId, `⛔ Kepribadian *${name}* adalah kepribadian bawaan dan tidak bisa dihapus.`);
    } else {
      await this._reply(msg, chatId,
        `❓ Kepribadian *${name}* tidak ditemukan.\nKetik */kepribadian* untuk lihat daftar.`
      );
    }
  }

  async _cmdIngat(msg, chatId, senderJid, args, isOwner) {
    // /ingat <key> <value>
    if (args.length < 2) {
      await this._reply(msg, chatId, 'Penggunaan: */ingat <key> <nilai>*');
      return;
    }
    const key   = args[0];
    const value = args.slice(1).join(' ');
    memoryEngine.setFact(isOwner ? 'global' : chatId, key, value, { source: senderJid });
    await this._reply(msg, chatId, `✅ Oke, aku ingat: *${key}* = "${value}"`);
  }

  async _cmdLupa(msg, chatId, senderJid, args, isOwner) {
    // /lupa <key>
    if (args.length < 1) {
      await this._reply(msg, chatId, 'Penggunaan: */lupa <key>*');
      return;
    }
    const key   = args[0];
    const scope = isOwner ? 'global' : chatId;
    memoryEngine.deleteFact(scope, key);
    await this._reply(msg, chatId, `🗑️ Fakta *${key}* dihapus.`);
  }

  async _cmdReset(msg, chatId, senderJid, isOwner) {
    memoryEngine.clearShortTerm(chatId);
    await this._reply(msg, chatId, '🔄 Konteks percakapan direset. Mulai dari awal!');
    memoryEngine.logEvent({
      type: 'decision', chatJid: chatId, userJid: senderJid,
      content: 'Context reset', metadata: { command: '/reset' },
    });
  }

  async _cmdMemoryStats(msg, chatId) {
    const stats = memoryEngine.getStats();
    let text = `*Memory Engine Stats* 🧠\n\n`;
    text += `Facts: ${stats.facts}\n`;
    text += `Users tracked: ${stats.users}\n`;
    text += `Chats tracked: ${stats.chats}\n`;
    text += `Behavioral events: ${stats.events}\n`;
    text += `Active STM slots: ${stats.stm_keys}\n`;
    await this._reply(msg, chatId, text);
  }

  // ── Search Command (/cari) ─────────────────────────────────────────────────

  async _cmdSearch(msg, chatId, senderJid, isOwner, args) {
    if (args.length === 0) {
      await this._reply(msg, chatId,
        '🔍 Penggunaan: */cari <pertanyaan atau topik*\n\nContoh:\n• /cari cara buat nasi goreng\n• /cari berita teknologi terbaru\n• /cari apa itu blockchain'
      );
      return;
    }

    const query = args.join(' ');
    await this._handleSearch(msg, chatId, senderJid, isOwner, query);
  }

  /**
   * Eksekusi pencarian, kirim hasilnya ke WhatsApp.
   * Dipanggil dari /cari command DAN dari natural search intent.
   */
  async _handleSearch(msg, chatId, senderJid, isOwner, rawQuery) {
    const policy = personalityEngine.getBehaviorPolicy(chatId);

    // Kirim indikator "sedang mencari"
    await this._sock.sendPresenceUpdate('composing', chatId);

    // Notifikasi sedang cari (biar user tahu bot aktif)
    const searchingMsg = policy.default_language === 'en'
      ? `🔍 Searching for: _${rawQuery}_`
      : `🔍 Sedang mencari: _${rawQuery}_`;
    await this._sock.sendMessage(chatId, { text: searchingMsg }, { quoted: msg });

    let result;
    try {
      result = await searchEngine.search(rawQuery, {
        chatId,
        userId: senderJid,
        isOwner,
      });
    } catch (err) {
      logger.error({ err }, '[Handler] Search engine error.');
      await this._sock.sendPresenceUpdate('available', chatId);
      await this._reply(msg, chatId, `⚠️ Pencarian gagal: ${err.message}`);
      return;
    }

    await this._sock.sendPresenceUpdate('available', chatId);

    // ── Kirim hasil ────────────────────────────────────────────────────────
    if (result.imageUrl) {
      try {
        const caption = result.summary
          ? (result.summary + (policy.search_summary_style !== 'brief' && result.sources.length > 0
              ? searchEngine.formatSources(result.sources) : '')).substring(0, 1024)
          : (result.imageCaption || `🖼️ ${result.searchQuery}`);

        // Kirim via URL — Baileys/WhatsApp server yang handle download-nya
        await this._sock.sendMessage(chatId, {
          image:   { url: result.imageUrl },
          caption,
        });
        logger.info(`[Nera] ✉️  Terkirim — ${result.summary ? 'search + gambar' : 'gambar (image intent)'}`);
      } catch (imgErr) {
        logger.warn({ err: imgErr }, '[Nera] ⚠️  Gambar gagal, kirim teks saja');
        if (result.summary) {
          await this._sendSearchText(msg, chatId, result, policy);
        } else {
          await this._reply(msg, chatId, `😕 Maaf, gambar *${result.searchQuery}* tidak bisa dikirim. Coba kata kunci berbeda.`);
        }
      }
    } else {
      if (result.summary) {
        await this._sendSearchText(msg, chatId, result, policy);
        logger.info(`[Nera] ✉️  Terkirim — hasil search (teks)`);
      } else {
        await this._reply(msg, chatId, `😕 Maaf, gambar *${result.searchQuery}* tidak ditemukan. Coba kata kunci yang lebih spesifik.`);
        logger.info(`[Nera] ✉️  Terkirim — gambar tidak ditemukan`);
      }
    }

    // Log ke memory
    memoryEngine.logEvent({
      type:    'reply',
      chatJid: chatId,
      userJid: senderJid,
      content: rawQuery,
      metadata: {
        feature:     'search',
        searchQuery: result.searchQuery,
        hasImage:    !!result.imageUrl,
        sourceCount: result.sources.length,
      },
    });

    memoryEngine.pushShortTerm(chatId, {
      role:    'assistant',
      content: `[Hasil pencarian: ${rawQuery}] ${(result.summary || result.imageCaption || '').substring(0, 200)}`,
      ts:      Date.now(),
    });
  }

  async _sendSearchText(msg, chatId, result, policy) {
    const showSources = policy.search_summary_style !== 'brief' && result.sources.length > 0;
    const text = result.summary
      + (showSources ? searchEngine.formatSources(result.sources) : '');

    await this._sock.sendMessage(chatId, { text }, { quoted: msg });
  }

  /**
   * Deteksi intent pencarian dari kalimat natural.
   * Return query string kalau ini adalah permintaan search, null kalau bukan.
   *
   * Sengaja pakai keyword matching (bukan Ollama) supaya tidak ada latency tambahan
   * untuk setiap pesan yang bukan search.
   */
  _detectSearchIntent(text) {
    if (!text) return null;
    let lower = text.toLowerCase().trim();

    // ── Strip nama bot / @mention dari awal pesan ─────────────────────────
    // User di grup sering prefix dengan nama bot: "nera cariin X", "@628xxx cari Y"
    const botName = config.identity.botName.toLowerCase();
    if (lower.startsWith(botName)) {
      lower = lower.slice(botName.length).replace(/^[\s,]+/, '').trim();
    }
    lower = lower.replace(/^@\S+[\s,]*/, '').trim();    // strip @628xxx atau @username apapun

    if (!lower) return null;

    // Pola permintaan search eksplisit
    const patterns = [
      // Indonesia — variasi cariin/carikan/cari
      /^(?:cariin|carikan|cari)\s+(.+)/i,
      /^tolong\s+(?:cariin|carikan|cari)\s+(.+)/i,
      /^(?:search|googling?)\s+(.+)/i,
      /^(?:info|informasi|berita|artikel)\s+(?:tentang|soal|mengenai)\s+(.+)/i,
      /^(?:apa\s+itu|apa\s+yang\s+dimaksud|jelaskan\s+tentang)\s+(.+)/i,
      /^(?:gimana|bagaimana)\s+cara\s+(.+)/i,
      /^(?:cari\s*tau|cari\s*tahu)\s+(.+)/i,
      /^(?:gue|saya|aku)\s+(?:mau|pengen|ingin)\s+(?:tau|tahu)\s+(.+)/i,
      /^(?:kasih|tunjukin|tunjukkan)\s+(?:foto|gambar|pic)\s+(.+)/i,
      /^(?:foto|gambar)\s+(.+)/i,
      // English
      /^(?:search|find|look\s+up)\s+(.+)/i,
      /^(?:what\s+is|what\s+are|who\s+is|how\s+to|how\s+do)\s+(.+)/i,
      /^(?:tell\s+me\s+about|find\s+info\s+about)\s+(.+)/i,
    ];

    for (const pattern of patterns) {
      const match = lower.match(pattern);
      if (match && match[1] && match[1].trim().length > 2) {
        return match[1].trim();
      }
    }

    return null; // bukan search intent
  }

  async _cmdHelp(msg, chatId, isOwner) {
    let text = `*Command Nera* 🤖\n\n`;
    text += `*/ping* — cek bot aktif\n`;
    text += `*/status* — info sistem\n`;
    text += `*/cari <topik>* — cari informasi di internet\n`;
    text += `*/kepribadian* — lihat daftar kepribadian\n`;
    text += `*/kepribadian [deskripsi]* — ubah kepribadian natural\n`;
    text += `*/kepribadian [nama]* — terapkan kepribadian dari daftar\n`;
    text += `*/kepribadian reset* — kembali ke default\n`;
    text += `*/hapus kepribadian [nama]* — hapus kepribadian custom\n`;
    text += `*/ingat <key> <nilai>* — simpan fakta\n`;
    text += `*/lupa <key>* — hapus fakta\n`;
    text += `*/reset* — reset konteks chat\n`;
    text += `*/help* — bantuan ini\n`;
    text += `\n💡 *Tip:* ketik /kepribadian lalu deskripsikan\n`;
    text += `_Contoh: /kepribadian yang elegan dan pintar_\n`;
    if (isOwner) {
      text += `\n*Owner only:*\n`;
      text += `*/memory* — statistik memori\n`;
    }
    await this._reply(msg, chatId, text);
  }

  // ── Utilities ──────────────────────────────────────────────────────────────

  async _reply(quotedMsg, chatId, text) {
    if (!this._sock) throw new Error('Socket not bound to MessageHandler');
    await this._sock.sendMessage(chatId, { text }, { quoted: quotedMsg });
    memoryEngine.logEvent({
      type: 'reply', chatJid: chatId,
      content: text.substring(0, 200),
      metadata: { feature: 'command_reply' },
    });
  }

  _extractText(msg) {
    const m = msg.message;
    if (!m) return '';
    return (
      m.conversation ||
      m.extendedTextMessage?.text ||
      m.imageMessage?.caption ||
      m.videoMessage?.caption ||
      m.documentMessage?.caption ||
      m.buttonsResponseMessage?.selectedButtonId ||
      m.listResponseMessage?.singleSelectReply?.selectedRowId ||
      ''
    ).trim();
  }

  _hasMedia(msg) {
    const m = msg.message;
    if (!m) return false;
    return !!(m.imageMessage || m.videoMessage || m.audioMessage || m.documentMessage || m.stickerMessage);
  }

  _sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

// Singleton
const messageHandler = new MessageHandler();
module.exports = messageHandler;
