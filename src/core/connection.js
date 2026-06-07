'use strict';

const path = require('path');
const fs   = require('fs');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  fetchLatestWaWebVersion,
} = require('@whiskeysockets/baileys');

const { Boom }   = require('@hapi/boom');
const pino       = require('pino');
const readline   = require('readline');

const config       = require('../config');
const logger       = require('../utils/logger');
const eventBus     = require('./eventBus');
const ownerAuth    = require('./ownerAuth');
const messageHandler = require('./messageHandler');

/**
 * ConnectionManager
 *
 * Koneksi WhatsApp menggunakan pola yang sudah terbukti stabil:
 *  - fetchLatestWaWebVersion  (bukan fetchLatestBaileysVersion)
 *  - auth: state langsung     (bukan makeCacheableSignalKeyStore)
 *  - Browsers.ubuntu('Chrome')
 *  - Tanya nomor bot interaktif kalau belum ada session
 *  - Pairing code request setelah delay 3 detik
 *  - Reconnect otomatis dengan backoff
 *  - Logged out → clear auth → mulai ulang
 */
class ConnectionManager {
  constructor() {
    this._sock           = null;
    this._state          = null;
    this._saveCreds      = null;
    this._savedPhone     = config.identity.botNumber; // dari .env
    this._reconnectCount = 0;
    this._shuttingDown   = false;
  }

  // ── Entry point ──────────────────────────────────────────────────────────────

  async start() {
    await this._connect();
  }

  // ── Koneksi Utama ────────────────────────────────────────────────────────────

  async _connect() {
    if (this._shuttingDown) return;

    // Load / reload session
    fs.mkdirSync(config.whatsapp.authDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(config.whatsapp.authDir);
    this._state     = state;
    this._saveCreds = saveCreds;

    // Kalau belum terdaftar dan nomor belum ada, tanya interaktif
    if (!state.creds.registered && !this._savedPhone) {
      const raw = await this._ask('📱 Nomor WhatsApp bot (contoh: 628xxx): ');
      this._savedPhone = raw.replace(/[^0-9]/g, '');
      logger.info(`[WA] Nomor bot: ${this._savedPhone}`);
    }

    // Ambil versi WA Web terbaru, fallback kalau gagal
    let version;
    try {
      const res = await fetchLatestWaWebVersion();
      version = res.version;
      logger.info(`[WA] Versi WA Web: ${version.join('.')}`);
    } catch {
      version = [2, 3000, 1040332525];
      logger.warn(`[WA] Gagal ambil versi terbaru, pakai fallback: ${version.join('.')}`);
    }

    // Buat socket
    this._sock = makeWASocket({
      version,
      logger:              pino({ level: 'silent' }),
      printQRInTerminal:   false,
      auth:                state,               // langsung, tanpa cache wrapper
      browser:             Browsers.ubuntu('Chrome'),
      syncFullHistory:     false,
      connectTimeoutMs:    60_000,
      markOnlineOnConnect: false,
    });

    this._attachHandlers(saveCreds);

    // Request pairing code kalau belum terdaftar
    if (!state.creds.registered && this._savedPhone) {
      await this._sleep(3000);
      await this._requestPairingCode();
    }
  }

  // ── Pairing Code ─────────────────────────────────────────────────────────────

  async _requestPairingCode() {
    try {
      const code = await this._sock.requestPairingCode(this._savedPhone);
      const fmt  = code.match(/.{1,4}/g)?.join('-') || code;

      console.log('\n┌─────────────────────────────────────────────┐');
      console.log(`│  🔑  PAIRING CODE : ${fmt.padEnd(23)}│`);
      console.log('├─────────────────────────────────────────────┤');
      console.log(`│  Nomor  : ${this._savedPhone.padEnd(34)}│`);
      console.log('│  Langkah:                                   │');
      console.log('│  1. Buka WhatsApp di HP kamu                │');
      console.log('│  2. ⋮ → Perangkat Tertaut → Tautkan         │');
      console.log('│  3. Pilih "Tautkan dengan nomor telepon"     │');
      console.log(`│  4. Masukkan kode: ${fmt.padEnd(24)}│`);
      console.log('│  ⚠️  Masukkan dalam 60 detik!               │');
      console.log('└─────────────────────────────────────────────┘\n');
    } catch (err) {
      logger.error(`[WA] Gagal request pairing code: ${err.message}`);
      logger.info('[WA] Coba ulang dalam 5 detik...');
      await this._sleep(5000);
      return this._connect(); // mulai ulang dari awal
    }
  }

  // ── Event Handlers ────────────────────────────────────────────────────────────

  _attachHandlers(saveCreds) {
    const sock = this._sock;
    let _lastOwnerRevalidate = 0;
    const REVALIDATE_INTERVAL = 5 * 60 * 1000; // 5 menit

    // Simpan credentials setiap ada update
    sock.ev.on('creds.update', saveCreds);

    // Status koneksi
    sock.ev.on('connection.update', async ({ connection, lastDisconnect, isNewLogin }) => {
      if (connection === 'open')  await this._onConnected();
      if (connection === 'close') await this._onClose(lastDisconnect);
      if (isNewLogin) logger.info('[WA] Login baru berhasil. Credentials tersimpan.');
    });

    // Pesan masuk → handler utama
    sock.ev.on('messages.upsert', async (upsert) => {
      await messageHandler.handle(upsert);
    });

    // Update kontak — throttle revalidasi owner: max 1x per 5 menit
    sock.ev.on('contacts.update', async () => {
      const now = Date.now();
      if (!ownerAuth.isResolved) return;
      if (now - _lastOwnerRevalidate < REVALIDATE_INTERVAL) return;
      _lastOwnerRevalidate = now;
      logger.info('[WA] Revalidasi owner (terjadwal)...');
      try { await ownerAuth.revalidate(); }
      catch (err) { logger.warn({ err }, '[WA] Revalidasi owner gagal (non-fatal).'); }
    });
  }

  // ── On Connected ──────────────────────────────────────────────────────────────

  async _onConnected() {
    this._reconnectCount = 0;
    logger.info('[WA] ✅ Terhubung ke WhatsApp!');
    eventBus.emit('wa:connected', { at: new Date().toISOString() });

    // Bind socket ke semua modul yang butuh akses kirim pesan
    ownerAuth.bindSocket(this._sock);
    messageHandler.bindSocket(this._sock);

    // Validasi owner ke server WA
    try {
      await ownerAuth.resolve();
    } catch (err) {
      logger.error({ err }, '[WA] Validasi owner gagal. Command sensitif dinonaktifkan.');
    }

    eventBus.emit('system:ready');
    logger.info('[WA] 🚀 Nera siap menerima pesan!');
  }

  // ── On Close ─────────────────────────────────────────────────────────────────

  async _onClose(lastDisconnect) {
    const reason     = new Boom(lastDisconnect?.error)?.output?.statusCode;
    const isLoggedOut = reason === DisconnectReason.loggedOut;

    logger.warn(`[WA] Koneksi putus. Kode: ${reason} | LoggedOut: ${isLoggedOut}`);
    eventBus.emit('wa:disconnected', { reason, isLoggedOut });

    if (isLoggedOut) {
      logger.warn('[WA] Session habis / logout. Bersihkan auth dan mulai pairing ulang...');
      await this._clearAuth();
      this._reconnectCount = 0;
      await this._connect();
      return;
    }

    // Reconnect biasa dengan backoff
    await this._scheduleReconnect();
  }

  // ── Reconnect dengan Backoff ──────────────────────────────────────────────────

  async _scheduleReconnect() {
    const max = config.whatsapp.maxReconnectAttempts;

    if (this._reconnectCount >= max) {
      logger.fatal(`[WA] Melebihi batas reconnect (${max}x). Bot berhenti.`);
      process.exit(1);
    }

    this._reconnectCount++;
    // Mulai dari 3 detik, naik eksponensial, max 60 detik
    const delay = Math.min(3000 * Math.pow(2, this._reconnectCount - 1), 60_000)
                  + Math.random() * 1000;

    logger.info(`[WA] Reconnect ke-${this._reconnectCount}/${max} dalam ${(delay/1000).toFixed(1)}s...`);
    eventBus.emit('wa:reconnecting', { attempt: this._reconnectCount, delayMs: delay });

    await this._sleep(delay);
    await this._connect();
  }

  // ── Utilities ─────────────────────────────────────────────────────────────────

  async _clearAuth() {
    try {
      const files = fs.readdirSync(config.whatsapp.authDir);
      for (const f of files) fs.unlinkSync(path.join(config.whatsapp.authDir, f));
      logger.info('[WA] Auth dibersihkan.');
    } catch (err) {
      logger.warn({ err }, '[WA] Gagal bersihkan auth (non-fatal).');
    }
  }

  _ask(question) {
    return new Promise(resolve => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.question(question, answer => {
        rl.close();
        resolve(answer.trim());
      });
    });
  }

  _sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async shutdown() {
    this._shuttingDown = true;
    logger.info('[WA] Menutup koneksi...');
    try { this._sock?.end(undefined); } catch (_) {}
  }

  get socket() { return this._sock; }
}

// Singleton
const connectionManager = new ConnectionManager();
module.exports = connectionManager;
