'use strict';
require('dotenv').config();

const path = require('path');

/**
 * Central config. All env access goes through here.
 * Nothing else should call process.env directly.
 */
const config = {
  identity: {
    ownerNumber: process.env.OWNER_NUMBER || '6285824076369',
    botNumber:   process.env.BOT_NUMBER   || '6287864595915',
    ownerName:   process.env.OWNER_NAME   || 'Ren',
    botName:     process.env.BOT_NAME     || 'Nera',
  },

  whatsapp: {
    authDir:     path.resolve(process.env.AUTH_DIR     || './auth'),
    sessionName: process.env.SESSION_NAME || 'nera-session',
    // Max reconnect attempts before giving up
    maxReconnectAttempts: 10,
    reconnectBaseDelayMs: 3000,
    reconnectMaxDelayMs:  60000,
  },

  ollama: {
    baseUrl:      process.env.OLLAMA_BASE_URL || 'http://localhost:11434',
    model:        process.env.OLLAMA_MODEL    || '',
    timeoutMs:    parseInt(process.env.OLLAMA_TIMEOUT || '60000', 10),
    concurrency:  parseInt(process.env.OLLAMA_CONCURRENCY || '3', 10),
    // Prompt used to validate model is actually responding
    testPrompt:   'Say "OK" and nothing else.',
  },

  system: {
    dataDir:  path.resolve(process.env.DATA_DIR || './data'),
    logLevel: process.env.LOG_LEVEL || 'info',
    env:      process.env.NODE_ENV  || 'production',
  },
};

// ── Derived JID helpers (format: number@s.whatsapp.net) ─────────────────────
function toJid(number) {
  // Strip non-digits, append WA suffix
  return `${String(number).replace(/\D/g, '')}@s.whatsapp.net`;
}

config.identity.ownerJidRaw = toJid(config.identity.ownerNumber);
config.identity.botJidRaw   = toJid(config.identity.botNumber);

module.exports = config;
