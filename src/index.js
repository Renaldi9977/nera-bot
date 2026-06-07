'use strict';

/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  NERA — WhatsApp AI Bot
 *  Entry point & startup orchestrator
 * ─────────────────────────────────────────────────────────────────────────────
 *
 *  Startup sequence (strictly ordered):
 *
 *    1. Init Memory Engine       — SQLite tables, prune old events
 *    2. Init Personality Engine  — load/default profiles from disk
 *    3. Init Ollama Client       — verify server, pick model, test model
 *    4. Connect WhatsApp         — session load, pairing if needed
 *    5. Resolve Owner            — onWhatsApp() validation (inside connection)
 *    6. Activate handlers        — MessageHandler binds to socket
 *    7. System ready             — emit system:ready
 *
 *  No step is skipped silently. Each failure is fatal and logged.
 */

require('dotenv').config();

const logger      = require('./utils/logger');
const memoryEngine  = require('./engines/memoryEngine');
const personalityEngine = require('./engines/personalityEngine');
const ollamaClient  = require('./core/ollamaClient');
const connection    = require('./core/connection');
const eventBus      = require('./core/eventBus');
const config        = require('./config');

// ── Banner ─────────────────────────────────────────────────────────────────

function printBanner() {
  const { botName, ownerName, botNumber, ownerNumber } = config.identity;
  console.log('\n');
  console.log('╔══════════════════════════════════════════════╗');
  console.log(`║   ${botName.padEnd(43)}║`);
  console.log('║   WhatsApp AI Bot — Powered by Baileys+Ollama║');
  console.log('╠══════════════════════════════════════════════╣');
  console.log(`║   Bot    : ${botNumber.padEnd(34)} ║`);
  console.log(`║   Owner  : ${ownerName} (${ownerNumber})${' '.repeat(Math.max(0, 22 - ownerName.length - String(ownerNumber).length))} ║`);
  console.log('╚══════════════════════════════════════════════╝');
  console.log('\n');
}

// ── Startup ────────────────────────────────────────────────────────────────

async function main() {
  printBanner();

  // ── Step 1: Memory Engine ────────────────────────────────────────────────
  logger.info('[Startup] Step 1/4 — Initializing Memory Engine...');
  try {
    await memoryEngine.init();   // async: sql.js loads WASM then opens DB file
  } catch (err) {
    logger.fatal({ err }, '[Startup] Memory Engine failed to initialize. Cannot continue.');
    process.exit(1);
  }

  // ── Step 2: Personality Engine ───────────────────────────────────────────
  // Already initialized at require() time (singleton loads from disk in constructor).
  logger.info('[Startup] Step 2/4 — Personality Engine ready (loaded from disk).');

  // ── Step 3: Ollama ───────────────────────────────────────────────────────
  logger.info('[Startup] Step 3/4 — Initializing Ollama...');
  try {
    await ollamaClient.init();
  } catch (err) {
    logger.fatal({ err }, '[Startup] Ollama initialization failed. Cannot continue without AI backend.');
    process.exit(1);
  }

  // ── Step 4: WhatsApp ─────────────────────────────────────────────────────
  logger.info('[Startup] Step 4/4 — Starting WhatsApp connection...');
  try {
    await connection.start();
  } catch (err) {
    logger.fatal({ err }, '[Startup] WhatsApp connection failed to start.');
    process.exit(1);
  }

  // ── system:ready is emitted by ConnectionManager after owner resolution ──
}

// ── Event bus diagnostics ──────────────────────────────────────────────────

eventBus.on('system:ready', () => {
  logger.info('════════════════════════════════════');
  logger.info('  ✅ NERA IS FULLY OPERATIONAL');
  logger.info(`  Model  : ${ollamaClient.model}`);
  logger.info('════════════════════════════════════');
});

eventBus.on('wa:disconnected', ({ reason }) => {
  logger.warn(`[Main] WA disconnected (code: ${reason})`);
});

eventBus.on('owner:resolved', ({ ownerIds }) => {
  logger.info({ ownerIds }, '[Main] Owner identity confirmed.');
});

eventBus.on('owner:resolution_failed', ({ reason }) => {
  logger.error(`[Main] Owner resolution failed: ${reason}. Sensitive commands will be blocked.`);
});

// ── Graceful Shutdown ──────────────────────────────────────────────────────

async function shutdown(signal) {
  logger.info(`[Main] Received ${signal}. Graceful shutdown...`);
  eventBus.emit('system:shutdown');
  await connection.shutdown();
  logger.info('[Main] Shutdown complete. Goodbye!');
  process.exit(0);
}

process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('uncaughtException', (err) => {
  logger.fatal({ err }, '[Main] Uncaught exception');
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  logger.fatal({ reason }, '[Main] Unhandled rejection');
  process.exit(1);
});

// ── Launch ─────────────────────────────────────────────────────────────────

main();
