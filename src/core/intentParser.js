'use strict';

const ollamaClient = require('./ollamaClient');
const logger       = require('../utils/logger');

/**
 * IntentParser
 *
 * Deteksi dan parse intent "ubah kepribadian" dari pesan natural.
 *
 * Flow:
 *  1. Cek cepat lewat keyword hints (tanpa API call) → kalau tidak ada hint, skip
 *  2. Kalau ada hint → kirim ke Ollama dengan prompt khusus yang minta JSON
 *  3. Ollama return: { is_personality_change: bool, changes: { param: value, ... }, reason: string }
 *  4. Caller terapkan changes ke PersonalityEngine
 *
 * Kenapa dua langkah?
 *  Supaya tidak setiap pesan bikin Ollama call tambahan.
 *  Keyword hints adalah filter murah sebelum AI dipanggil.
 */

// ── Keyword Hints ──────────────────────────────────────────────────────────────
// Kata-kata yang MUNGKIN menandakan user mau ubah perilaku bot.
// False positive tidak masalah — Ollama yang putuskan finalnya.

const HINTS = [
  // Perintah langsung
  'jangan', 'kurang', 'lebih', 'mulai sekarang', 'doang', 'aja',
  'serius', 'santai', 'formal', 'casual', 'kalem', 'tegas',
  'singkat', 'panjang', 'detail', 'ringkas', 'pendek',
  'emoji', 'stiker', 'ketawa', 'bercanda', 'humor',
  'sopan', 'biasa', 'gaul', 'baku', 'kaku',
  'bahasa', 'inggris', 'indonesia', 'campur',
  'diam', 'aktif', 'jawab', 'balas',
  // Frasa ubah perilaku
  'gaya kamu', 'cara kamu', 'sifat kamu', 'kepribadian',
  'mulai sekarang kamu', 'dari sekarang', 'doain gua', 'ok siap',
  'nggak perlu', 'gak usah', 'please', 'tolong',
  // Respons ke perilaku bot sebelumnya
  'terlalu', 'keseringan', 'kebanyakan', 'kurangin', 'tambahin',
  'udah cukup', 'stop', 'berhenti',
];

// ── Prompt template untuk Ollama ──────────────────────────────────────────────

const PARSE_SYSTEM = `Kamu adalah parser intent untuk bot WhatsApp bernama Nera.
Tugasmu HANYA menganalisis apakah sebuah pesan adalah permintaan untuk mengubah PERILAKU atau GAYA BICARA Nera.

Parameter yang bisa diubah dan artinya:
- verbosity_level (1-10): panjang jawaban. 1=sangat singkat, 10=sangat panjang
- formality_level (1-10): formalitas. 1=sangat santai, 10=sangat formal
- humor_level (1-10): humor. 1=serius total, 10=sangat lucu/playful
- sarcasm_level (1-10): sarkasme. 1=tidak ada, 10=sangat sarkastik
- slang_level (1-10): bahasa gaul. 1=baku, 10=sangat gaul
- default_language: bahasa utama. nilai: "id", "en", "mixed"
- politeness_level (1-10): kesopanan. 1=blunt, 10=sangat sopan
- emoji_rate (1-10): frekuensi emoji. 0=tidak pernah, 10=selalu
- auto_reply_mode: kapan balas. nilai: "always", "smart", "mentions_only", "off"
- ask_back_threshold (1-10): kapan balik tanya. 1=tidak pernah, 10=selalu tanya dulu
- silence_threshold (1-10): selektivitas. 1=balas semua, 10=sangat selektif
- detail_strategy: kedalaman. nilai: "minimal", "adaptive", "comprehensive"
- reply_delay_style: kecepatan. nilai: "instant", "natural", "slow"
- conflict_style: gaya konflik. nilai: "avoidant", "diplomatic", "assertive", "direct"
- confirmation_bias_guard (1-10): kritis. 1=selalu setuju, 10=berani koreksi

Kamu WAJIB return JSON saja, tidak boleh ada teks lain sama sekali.

Format response:
{
  "is_personality_change": true/false,
  "changes": { "nama_param": nilai, ... },
  "natural_reply": "Konfirmasi singkat dan natural dalam bahasa yang sama dengan pesan user"
}

Kalau bukan permintaan ubah perilaku, return:
{ "is_personality_change": false, "changes": {}, "natural_reply": "" }

Aturan penting:
- Hanya ubah parameter yang benar-benar relevan dengan pesan
- Jangan over-interpret. "bagus" bukan permintaan ubah perilaku
- natural_reply harus singkat, konfirmasi bahwa Nera mengerti dan akan berubah
- Jangan sebut nama parameter dalam natural_reply, bicara seperti manusia
`;

// ── IntentParser class ────────────────────────────────────────────────────────

class IntentParser {
  /**
   * Cek apakah pesan mengandung permintaan ubah perilaku.
   * Langkah 1: keyword filter (murah)
   * Langkah 2: kalau lolos, Ollama parse (akurat)
   *
   * @param {string} text  - Pesan user
   * @param {string} lang  - Bahasa aktif ('id'|'en'|'mixed')
   * @returns {Promise<{
   *   isPersonalityChange: boolean,
   *   changes: object,
   *   naturalReply: string
   * }>}
   */
  async detect(text, lang = 'id') {
    const lower = text.toLowerCase();

    // ── Step 1: keyword hint filter ──────────────────────────────────────────
    const hasHint = HINTS.some(h => lower.includes(h));
    if (!hasHint) {
      return { isPersonalityChange: false, changes: {}, naturalReply: '' };
    }

    // ── Step 2: Ollama parse ─────────────────────────────────────────────────
    if (!ollamaClient.ready) {
      return { isPersonalityChange: false, changes: {}, naturalReply: '' };
    }

    let raw;
    try {
      raw = await ollamaClient.chat([
        { role: 'system', content: PARSE_SYSTEM },
        { role: 'user',   content: text },
      ], {
        options: { temperature: 0.1, num_predict: 300 }, // rendah = konsisten
      });
    } catch (err) {
      logger.warn({ err }, '[IntentParser] Ollama parse failed (non-fatal).');
      return { isPersonalityChange: false, changes: {}, naturalReply: '' };
    }

    // ── Step 3: parse JSON ───────────────────────────────────────────────────
    try {
      const clean  = raw.replace(/```json|```/g, '').trim();
      const parsed = JSON.parse(clean);

      if (!parsed.is_personality_change) {
        return { isPersonalityChange: false, changes: {}, naturalReply: '' };
      }

      logger.info({ changes: parsed.changes }, '[IntentParser] Personality change detected.');
      return {
        isPersonalityChange: true,
        changes:      parsed.changes      || {},
        naturalReply: parsed.natural_reply || 'Oke, siap.',
      };
    } catch (err) {
      logger.debug({ raw, err }, '[IntentParser] JSON parse failed (non-fatal).');
      return { isPersonalityChange: false, changes: {}, naturalReply: '' };
    }
  }
}

// Singleton
const intentParser = new IntentParser();
module.exports = intentParser;
