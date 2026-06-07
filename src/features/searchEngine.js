'use strict';

const axios    = require('axios');
const cheerio  = require('cheerio');
const logger   = require('../utils/logger');
const ollamaClient      = require('../core/ollamaClient');
const personalityEngine = require('../engines/personalityEngine');
const memoryEngine      = require('../engines/memoryEngine');

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * SEARCH ENGINE
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Web search priority:
 *  1. Serper.dev (Google, SERPER_API_KEY)  ← utama
 *  2. SearXNG public instances             ← fallback gratis
 *  3. DuckDuckGo Instant Answer            ← fallback
 *  4. DuckDuckGo HTML scrape               ← last resort
 *
 * Image search:
 *  1. Serper /images → imageUrl (URL langsung ke Baileys, WA yang download)
 *  2. DuckDuckGo image → URL fallback
 *
 * CATATAN PENTING — Kenapa URL, bukan buffer:
 *  Serper mengembalikan URL Google CDN (encrypted-tbn0.gstatic.com) yang tidak
 *  bisa di-download langsung sebagai arraybuffer karena butuh cookie/session
 *  Google. Solusi: kirim URL ke Baileys, WhatsApp server yang handle download.
 *  Baileys mendukung { image: { url: '...' } } secara native.
 */

const TIMEOUT     = 12000;
const IMG_TIMEOUT = 10000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const SERPER_SEARCH_URL = 'https://google.serper.dev/search';
const SERPER_IMAGES_URL = 'https://google.serper.dev/images';
const SERPER_NEWS_URL   = 'https://google.serper.dev/news';

const SEARX_INSTANCES = [
  'https://searx.be',
  'https://search.bus-hit.me',
  'https://paulgo.io',
  'https://searxng.site',
];

class SearchEngine {
  constructor() {
    this._http = axios.create({
      timeout: TIMEOUT,
      headers: {
        'User-Agent': UA,
        'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8',
        'Accept': 'text/html,application/json,*/*',
      },
    });
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  /**
   * Main search.
   * Returns:
   *   summary      : string | null   — teks ringkasan (null jika image shortcut)
   *   imageUrl     : string | null   — URL gambar untuk dikirim via Baileys
   *   imageCaption : string | null   — caption gambar
   *   sources      : array           — daftar sumber
   *   searchQuery  : string          — query yang dipakai
   */
  async search(rawQuery, { chatId, userId, isOwner } = {}) {
    const policy = personalityEngine.getBehaviorPolicy(chatId);

    logger.info(`[Search] ─── Mulai pencarian ───`);
    logger.info({ rawQuery }, `[Search] Query asli`);

    // ── Step 1: Build smart query ──────────────────────────────────────────
    logger.info(`[Search] ↳ Step 1/5  Optimasi query via AI...`);
    const { searchQuery, intent } = await this._buildSmartQuery(rawQuery, policy);
    logger.info({ rawQuery, searchQuery, intent }, `[Search] ↳ Step 1/5  ✓ Query siap`);

    // ── Step 2: Web search ─────────────────────────────────────────────────
    logger.info(`[Search] ↳ Step 2/5  Mencari di web...`);
    const results = await this._webSearch(searchQuery);

    if (results.length === 0) {
      logger.warn(`[Search] ↳ Step 2/5  ✗ Tidak ada hasil`);
      logger.warn(`[Search] ─── Selesai (gagal) ───`);
      return { summary: this._noResultMsg(rawQuery, policy), imageUrl: null, imageCaption: null, sources: [], searchQuery };
    }
    logger.info({ count: results.length, source: results[0].source }, `[Search] ↳ Step 2/5  ✓ ${results.length} hasil`);

    // ── Step 3: Fetch konten halaman pertama ────────────────────────────────
    let pageContent = null;
    if (policy.search_summary_style !== 'brief' && results[0]?.url) {
      logger.info(`[Search] ↳ Step 3/5  Membaca konten halaman...`);
      pageContent = await this._fetchContent(results[0].url);
      if (pageContent) logger.info(`[Search] ↳ Step 3/5  ✓ Konten ${pageContent.length} chars`);
      else             logger.warn(`[Search] ↳ Step 3/5  ⚠ Konten tidak bisa dibaca`);
    } else {
      logger.info(`[Search] ↳ Step 3/5  — Dilewati (mode brief)`);
    }

    // ── Step 4: Image search → URL ─────────────────────────────────────────
    logger.info(`[Search] ↳ Step 4/5  Mencari gambar...`);
    const imageUrl = await this._searchImages(searchQuery);
    if (imageUrl) logger.info(`[Search] ↳ Step 4/5  ✓ Gambar URL siap`);
    else          logger.warn(`[Search] ↳ Step 4/5  ⚠ Tidak ada gambar`);

    // ── Shortcut: user minta foto + gambar ketemu ──────────────────────────
    // Tidak perlu AI summary — langsung kirim gambar dengan caption sederhana.
    if (intent === 'image' && imageUrl) {
      logger.info(`[Search] ─── Selesai ✓ (image shortcut) ───`);
      memoryEngine.logEvent({
        type: 'decision', chatJid: chatId, userJid: userId,
        content: rawQuery.substring(0, 200),
        metadata: { feature: 'search', searchQuery, intent, hasImage: true, shortcut: true },
      });
      return {
        summary:      null,
        imageUrl,
        imageCaption: `🖼️ *${searchQuery}*`,
        sources:      [],
        searchQuery,
      };
    }

    // ── Step 5: AI Summary ─────────────────────────────────────────────────
    logger.info(`[Search] ↳ Step 5/5  Membuat ringkasan AI...`);
    const summary = await this._buildSummary(rawQuery, results, pageContent, policy);
    logger.info(`[Search] ↳ Step 5/5  ✓ Ringkasan ${summary.length} chars`);

    memoryEngine.logEvent({
      type: 'decision', chatJid: chatId, userJid: userId,
      content: rawQuery.substring(0, 200),
      metadata: { feature: 'search', searchQuery, intent, resultCount: results.length, hasImage: !!imageUrl },
    });

    logger.info(`[Search] ─── Selesai ✓ ───`);
    return {
      summary,
      imageUrl,
      imageCaption: imageUrl ? `🔍 ${searchQuery}` : null,
      sources:      results.slice(0, 3),
      searchQuery,
    };
  }

  // ── Step 1: Smart Query ────────────────────────────────────────────────────

  async _buildSmartQuery(rawQuery, policy) {
    if (!ollamaClient.ready) return { searchQuery: rawQuery, intent: 'general' };
    try {
      const lang = policy.default_language === 'en' ? 'English' : 'Bahasa Indonesia or English';
      const raw  = await ollamaClient.chat([{ role: 'user', content:
`Ubah permintaan berikut menjadi query pencarian optimal. Return JSON SAJA, tanpa teks lain:
{"searchQuery":"max 7 kata","intent":"factual|news|how-to|definition|image|general"}

Aturan:
- Hapus kata percakapan (cariin, tolong, gue mau tau, dll)
- Pertahankan kata kunci inti
- Bahasa: ${lang}
- Kalau user minta foto/gambar: intent = "image", sertakan kata kuncinya saja

Permintaan: "${rawQuery}"`,
      }], { options: { temperature: 0.1, num_predict: 60 } });

      const parsed = JSON.parse(raw.replace(/```json|```/g, '').trim());
      return { searchQuery: (parsed.searchQuery || rawQuery).trim(), intent: parsed.intent || 'general' };
    } catch {
      return { searchQuery: rawQuery, intent: 'general' };
    }
  }

  // ── Step 2: Web Search ─────────────────────────────────────────────────────

  async _webSearch(query) {
    const serperKey = process.env.SERPER_API_KEY || '';
    if (serperKey) {
      logger.info(`[Search]    ↳ Serper.dev (Google)...`);
      const r = await this._serperSearch(query, serperKey);
      if (r.length) return r;
      logger.warn(`[Search]    ↳ Serper gagal → SearXNG`);
    }

    logger.info(`[Search]    ↳ SearXNG...`);
    const searx = await this._searxSearch(query);
    if (searx.length) return searx;
    logger.warn(`[Search]    ↳ SearXNG gagal → DuckDuckGo`);

    logger.info(`[Search]    ↳ DuckDuckGo...`);
    const ddgIA   = await this._ddgInstantAnswer(query);
    if (ddgIA.length >= 2) return ddgIA;

    const ddgHTML = await this._ddgHtmlSearch(query);
    const combined = [...ddgIA, ...ddgHTML];
    const seen = new Set();
    return combined.filter(r => r.url && !seen.has(r.url) && seen.add(r.url)).slice(0, 5);
  }

  // ── Serper Web ─────────────────────────────────────────────────────────────

  async _serperSearch(query, apiKey) {
    try {
      const resp = await this._http.post(
        SERPER_SEARCH_URL,
        { q: query, num: 8, gl: 'id', hl: 'id' },
        { headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' } }
      );
      const data = resp.data || {};
      const results = [];

      if (data.answerBox?.answer || data.answerBox?.snippet) {
        results.push({
          title:   data.answerBox.title || query,
          snippet: data.answerBox.answer || data.answerBox.snippet,
          url:     data.answerBox.link || '',
          source:  'Google Featured',
        });
      }
      if (data.knowledgeGraph?.description) {
        results.push({
          title:   data.knowledgeGraph.title || query,
          snippet: data.knowledgeGraph.description,
          url:     data.knowledgeGraph.website || data.knowledgeGraph.descriptionLink || '',
          source:  data.knowledgeGraph.type || 'Knowledge Graph',
        });
      }
      for (const r of (data.organic || []).slice(0, 6)) {
        results.push({ title: r.title, snippet: r.snippet || '', url: r.link, source: this._hostname(r.link), date: r.date || null });
      }

      if (results.length) logger.info({ count: results.length }, `[Search]    ✓ Serper berhasil`);
      return results;
    } catch (err) {
      logger.warn({ err }, `[Search]    Serper web error`);
      return [];
    }
  }

  // ── Step 4: Image Search → returns URL string ─────────────────────────────
  // PENTING: Kembalikan URL string, BUKAN buffer.
  // URL dikirim langsung ke Baileys → { image: { url } }
  // WhatsApp server yang download gambarnya, bukan bot kita.

  async _searchImages(query) {
    const serperKey = process.env.SERPER_API_KEY || '';

    if (serperKey) {
      const url = await this._serperImageUrl(query, serperKey);
      if (url) return url;
      logger.warn(`[Search]    ↳ Serper image gagal → DDG`);
    }

    return this._ddgImageUrl(query);
  }

  /**
   * Ambil URL gambar terbaik dari Serper /images
   * Kembalikan URL string (bukan download buffer)
   */
  async _serperImageUrl(query, apiKey) {
    try {
      const resp = await this._http.post(
        SERPER_IMAGES_URL,
        { q: query, num: 10, gl: 'id' },
        { headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' } }
      );

      const images = resp.data?.images || [];
      logger.info({ count: images.length }, `[Search]    Serper images: ${images.length} hasil`);

      if (images.length === 0) return null;

      // Prioritaskan imageUrl (sumber asli), fallback ke thumbnailUrl
      for (const img of images.slice(0, 5)) {
        // imageUrl dari sumber asli biasanya bisa diakses langsung
        if (img.imageUrl && img.imageUrl.startsWith('https://') && !img.imageUrl.includes('encrypted-tbn')) {
          logger.info(`[Search]    ✓ Serper image URL (source): ${this._hostname(img.imageUrl)}`);
          return img.imageUrl;
        }
      }

      // Fallback: pakai thumbnailUrl (encrypted-tbn atau lainnya)
      for (const img of images.slice(0, 5)) {
        if (img.imageUrl?.startsWith('https://')) {
          logger.info(`[Search]    ✓ Serper image URL (thumbnail): ditemukan`);
          return img.imageUrl;
        }
        if (img.thumbnailUrl?.startsWith('https://')) {
          logger.info(`[Search]    ✓ Serper image URL (thumbnailUrl): ditemukan`);
          return img.thumbnailUrl;
        }
      }

      return null;
    } catch (err) {
      logger.warn({ err }, `[Search]    Serper image error`);
      return null;
    }
  }

  /**
   * DDG image fallback — kembalikan URL (bukan buffer)
   */
  async _ddgImageUrl(query) {
    try {
      const tokenResp = await this._http.get('https://duckduckgo.com/', {
        params: { q: query, iax: 'images', ia: 'images' },
        timeout: IMG_TIMEOUT,
      });
      const vqdMatch = String(tokenResp.data).match(/vqd=['"]([^'"]{10,})['"]/);
      if (!vqdMatch) return null;

      const imgResp = await this._http.get('https://duckduckgo.com/i.js', {
        params: { q: query, vqd: vqdMatch[1], f: ',,,', p: 1 },
        timeout: IMG_TIMEOUT,
        headers: { 'Referer': 'https://duckduckgo.com/' },
      });

      for (const img of (imgResp.data?.results || []).slice(0, 5)) {
        if (img?.image?.startsWith('https://') && !img.image.includes('encrypted-tbn')) {
          logger.info(`[Search]    ✓ DDG image URL: ${this._hostname(img.image)}`);
          return img.image;
        }
      }

      // Last resort: pakai apapun yang ada
      const first = (imgResp.data?.results || [])[0];
      if (first?.image?.startsWith('https://')) return first.image;

      return null;
    } catch (err) {
      logger.debug({ err }, `[Search]    DDG image error`);
      return null;
    }
  }

  // ── SearXNG ────────────────────────────────────────────────────────────────

  async _searxSearch(query) {
    for (const base of SEARX_INSTANCES) {
      try {
        const resp = await this._http.get(`${base}/search`, {
          params: { q: query, format: 'json', categories: 'general', language: 'auto' },
          timeout: 8000,
        });
        const results = (resp.data?.results || []).filter(r => r.url && r.title);
        if (results.length > 0) {
          logger.info({ source: base, count: results.length }, `[Search]    ✓ SearXNG berhasil`);
          return results.slice(0, 5).map(r => ({
            title: r.title, snippet: r.content || r.title, url: r.url, source: r.engine || this._hostname(r.url),
          }));
        }
      } catch (err) {
        logger.debug({ err, source: base }, `[Search]    SearXNG instance gagal`);
      }
    }
    return [];
  }

  // ── DDG Instant Answer ─────────────────────────────────────────────────────

  async _ddgInstantAnswer(query) {
    try {
      const resp = await this._http.get('https://api.duckduckgo.com/', {
        params: { q: query, format: 'json', no_html: 1, skip_disambig: 1, kl: 'id-id' },
      });
      const ia = resp.data || {};
      const out = [];
      if (ia.AbstractText) out.push({ title: ia.Heading || query, snippet: ia.AbstractText, url: ia.AbstractURL || '', source: ia.AbstractSource || 'DDG' });
      for (const t of (ia.RelatedTopics || []).slice(0, 4)) {
        if (t.Text && t.FirstURL) out.push({ title: t.Text.substring(0, 80), snippet: t.Text, url: t.FirstURL, source: 'DDG' });
        if (t.Topics) for (const s of t.Topics.slice(0, 2)) {
          if (s.Text && s.FirstURL) out.push({ title: s.Text.substring(0, 80), snippet: s.Text, url: s.FirstURL, source: 'DDG' });
        }
      }
      return out;
    } catch { return []; }
  }

  // ── DDG HTML Scrape ────────────────────────────────────────────────────────

  async _ddgHtmlSearch(query) {
    try {
      const resp = await this._http.post(
        'https://html.duckduckgo.com/html/',
        new URLSearchParams({ q: query, kl: 'id-id' }).toString(),
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Referer': 'https://duckduckgo.com/' } }
      );
      const $ = cheerio.load(resp.data);
      const results = [];
      const selectors = ['.result__body', '.results_links', '.result'];
      for (const sel of selectors) {
        if ($(sel).length === 0) continue;
        $(sel).slice(0, 5).each((_, el) => {
          const title   = $(el).find('a.result__a, .result__title a, h2 a').first().text().trim();
          const snippet = $(el).find('.result__snippet, .result-snippet').first().text().trim();
          const url     = $(el).find('.result__url, .result__extras__url').first().text().trim();
          if (title && (snippet || url)) {
            results.push({ title, snippet: snippet || title, url: url.startsWith('http') ? url : `https://${url}`, source: 'DDG' });
          }
        });
        if (results.length > 0) break;
      }
      return results;
    } catch (err) {
      logger.debug({ err }, `[Search]    DDG HTML error`);
      return [];
    }
  }

  // ── Step 3: Jina AI Content Fetch ─────────────────────────────────────────

  async _fetchContent(url) {
    if (!url || url.includes('duckduckgo.com') || url.includes('searx')) return null;
    try {
      const resp = await this._http.get(`https://r.jina.ai/${url}`, {
        headers: { 'Accept': 'text/plain', 'X-Return-Format': 'text' },
        timeout: 8000,
      });
      return String(resp.data || '').substring(0, 2500).trim() || null;
    } catch { return null; }
  }

  // ── Step 5: AI Summary ─────────────────────────────────────────────────────

  async _buildSummary(rawQuery, results, pageContent, policy) {
    if (!ollamaClient.ready) return this._fallbackSummary(rawQuery, results, policy);

    const lang     = policy.default_language === 'en' ? 'English' : 'Bahasa Indonesia';
    const guide    = { brief: 'Jawab 2-3 kalimat saja.', balanced: 'Jawab 1 paragraf informatif.', detailed: 'Jawab lengkap dan terstruktur.' };
    const useEmoji = policy.emoji_rate >= 5;

    const resultsBlock = results.slice(0, 3).map((r, i) => `[${i+1}] ${r.title}\n${r.snippet}`).join('\n\n');
    const contentBlock = pageContent ? `\n\n--- Konten halaman ---\n${pageContent}` : '';

    try {
      const summary = await ollamaClient.chat([{ role: 'user', content:
`Jawab pertanyaan berikut berdasarkan hasil pencarian web.

Pertanyaan: "${rawQuery}"

Hasil:
${resultsBlock}${contentBlock}

WAJIB diikuti:
- Bahasa: ${lang}
- ${guide[policy.search_summary_style] || guide.balanced}
- Verbositas: ${policy.verbosity_level}/10
- Emoji: ${useEmoji ? 'boleh secukupnya' : 'jangan pakai'}
- Format WhatsApp: boleh *bold* untuk poin penting
- Jangan kalimat pembuka klise
- Sebutkan nama situs sumber, bukan URL
- DILARANG menyebut kamu tidak bisa kirim foto/gambar/file apapun
- DILARANG menulis URL atau link apapun dalam jawaban
- Kalau pertanyaan tentang foto/gambar: tulis deskripsi singkat subjeknya saja`
      }], { options: { temperature: 0.2, num_predict: 600 } });
      return summary.trim();
    } catch (err) {
      logger.warn({ err }, `[Search]    Ollama summary gagal`);
      return this._fallbackSummary(rawQuery, results, policy);
    }
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  _fallbackSummary(query, results, policy) {
    if (!results.length) return this._noResultMsg(query, policy);
    const count = policy.search_summary_style === 'brief' ? 1 : policy.search_summary_style === 'detailed' ? 4 : 2;
    const lines = [`🔍 *${query}*\n`];
    for (const r of results.slice(0, count)) {
      lines.push(`*${r.title}*`);
      lines.push(r.snippet);
      if (r.url && !r.url.includes('duckduckgo')) lines.push(`_${this._hostname(r.url)}_`);
      lines.push('');
    }
    return lines.join('\n').trim();
  }

  _noResultMsg(query, policy) {
    return policy.default_language === 'en'
      ? `Sorry, no results found for "*${query}*". Try different keywords.`
      : `Maaf, tidak ada hasil untuk "*${query}*". Coba kata kunci berbeda.`;
  }

  formatSources(sources) {
    if (!sources?.length) return '';
    const lines = ['\n\n📎 *Sumber:*'];
    sources.forEach((s, i) => {
      const host = this._hostname(s.url) || s.source || 'web';
      lines.push(`${i + 1}. ${(s.title || '').substring(0, 55)}\n   _${host}_`);
    });
    return lines.join('\n');
  }

  _hostname(url) {
    try { return new URL(url).hostname.replace('www.', ''); } catch { return ''; }
  }
}

const searchEngine = new SearchEngine();
module.exports = searchEngine;
