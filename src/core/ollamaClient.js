'use strict';

const axios    = require('axios');
const readline = require('readline');
const config   = require('../config');
const logger   = require('../utils/logger');
const eventBus = require('./eventBus');

// p-queue v7 is ESM-only; use dynamic import wrapper
let PQueue;
async function getQueue() {
  if (!PQueue) {
    const mod = await import('p-queue');
    PQueue = mod.default;
  }
  return PQueue;
}

/**
 * OllamaClient
 *
 * Handles all communication with the local Ollama server.
 * Responsibilities:
 *  1. Verify server is reachable at startup.
 *  2. List available models.
 *  3. Validate configured model exists (or prompt for selection).
 *  4. Test the chosen model with a real prompt before declaring ready.
 *  5. Queue requests so concurrent chats don't collide.
 *  6. Expose a clean chat() API for the rest of the system.
 */
class OllamaClient {
  constructor() {
    this.baseUrl    = config.ollama.baseUrl;
    this.model      = null;
    this.ready      = false;
    this._queue     = null;
    this._http      = axios.create({
      baseURL: this.baseUrl,
      timeout: config.ollama.timeoutMs,
    });
  }

  // ── Initialization ─────────────────────────────────────────────────────────

  /**
   * Full initialization sequence.
   * Must complete before bot starts taking messages.
   */
  async init() {
    logger.info('[Ollama] Starting initialization...');

    // 1. Verify server reachable
    const models = await this._fetchAvailableModels();

    // 2. Resolve which model to use
    const chosen = await this._resolveModel(models);
    this.model = chosen;

    // 3. Test the model actually responds
    await this._testModel();

    // 4. Init request queue
    const QueueClass = await getQueue();
    this._queue = new QueueClass({ concurrency: config.ollama.concurrency });

    this.ready = true;
    logger.info(`[Ollama] ✓ Ready. Model: "${this.model}" | Concurrency: ${config.ollama.concurrency}`);
    eventBus.emit('ollama:ready', { model: this.model });
  }

  /**
   * GET /api/tags — returns list of installed model names.
   * @returns {string[]}
   */
  async _fetchAvailableModels() {
    logger.info(`[Ollama] Contacting server at ${this.baseUrl} ...`);
    let resp;
    try {
      resp = await this._http.get('/api/tags');
    } catch (err) {
      const msg = `[Ollama] Cannot reach server at ${this.baseUrl}: ${err.message}`;
      logger.fatal(msg);
      eventBus.emit('ollama:failed', { reason: 'server_unreachable', error: err.message });
      throw new Error(msg);
    }

    const models = (resp.data.models || []).map(m => m.name).filter(Boolean);

    if (models.length === 0) {
      const msg = '[Ollama] Server is up but no models are installed. Run: ollama pull <model>';
      logger.fatal(msg);
      eventBus.emit('ollama:failed', { reason: 'no_models' });
      throw new Error(msg);
    }

    logger.info({ models }, `[Ollama] ${models.length} model(s) available`);
    return models;
  }

  /**
   * Determine which model to use.
   *  - If OLLAMA_MODEL is set and valid → use it.
   *  - If OLLAMA_MODEL is set but invalid → fatal error (never silent fallback).
   *  - If not set → interactive selection in terminal.
   *
   * @param {string[]} available
   * @returns {string}
   */
  async _resolveModel(available) {
    const requested = config.ollama.model.trim();

    if (requested) {
      // Exact match or prefix match (e.g. "llama3" matches "llama3:latest")
      const match = available.find(m =>
        m === requested || m.startsWith(requested + ':')
      );
      if (!match) {
        const msg =
          `[Ollama] Configured model "${requested}" NOT found in server.\n` +
          `Available: ${available.join(', ')}\n` +
          `Fix OLLAMA_MODEL in .env or run: ollama pull ${requested}`;
        logger.fatal(msg);
        eventBus.emit('ollama:failed', { reason: 'model_not_found', requested, available });
        throw new Error(msg);
      }
      logger.info(`[Ollama] Model from config: "${match}"`);
      return match;
    }

    // Interactive selection
    return this._promptModelSelection(available);
  }

  /**
   * CLI interactive model picker.
   * @param {string[]} models
   * @returns {Promise<string>}
   */
  _promptModelSelection(models) {
    return new Promise((resolve, reject) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

      console.log('\n┌─────────────────────────────────────────────┐');
      console.log('│         OLLAMA — SELECT A MODEL              │');
      console.log('└─────────────────────────────────────────────┘');
      models.forEach((m, i) => console.log(`  [${i + 1}] ${m}`));
      console.log('');

      const ask = () => {
        rl.question(`  Enter number (1-${models.length}): `, (answer) => {
          const idx = parseInt(answer, 10) - 1;
          if (idx >= 0 && idx < models.length) {
            rl.close();
            console.log(`  → Selected: ${models[idx]}\n`);
            resolve(models[idx]);
          } else {
            console.log(`  ✗ Invalid. Enter a number between 1 and ${models.length}.`);
            ask();
          }
        });
      };
      ask();

      rl.on('error', reject);
    });
  }

  /**
   * Send a test prompt to verify the model actually generates a response.
   * Throws if model fails to respond.
   */
  async _testModel() {
    logger.info(`[Ollama] Testing model "${this.model}" ...`);
    try {
      const resp = await this._http.post('/api/chat', {
        model:    this.model,
        stream:   false,
        messages: [{ role: 'user', content: config.ollama.testPrompt }],
      });

      const text = resp.data?.message?.content?.trim();
      if (!text) throw new Error('Empty response from model');
      logger.info(`[Ollama] Model test ✓  Response: "${text.substring(0, 60)}"`);
    } catch (err) {
      const msg = `[Ollama] Model "${this.model}" failed test prompt: ${err.message}`;
      logger.fatal(msg);
      eventBus.emit('ollama:failed', { reason: 'model_test_failed', error: err.message });
      throw new Error(msg);
    }
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  /**
   * Send a chat request to Ollama.
   * All requests go through the queue to prevent collisions.
   *
   * @param {object[]} messages  - Conversation messages array [{role, content}]
   * @param {object}   [options] - Override options (temperature, etc.)
   * @returns {Promise<string>}  - Model response text
   */
  async chat(messages, options = {}) {
    if (!this.ready) {
      throw new Error('[Ollama] Client not ready. Call init() first.');
    }

    return this._queue.add(async () => {
      const payload = {
        model:   this.model,
        stream:  false,
        messages,
        ...options,
      };

      logger.debug({ model: this.model, msgCount: messages.length }, '[Ollama] → chat request');

      try {
        const resp = await this._http.post('/api/chat', payload);
        const text = resp.data?.message?.content;
        if (!text) throw new Error('Model returned empty content');
        logger.debug({ chars: text.length }, '[Ollama] ← chat response');
        return text;
      } catch (err) {
        if (err.code === 'ECONNABORTED') {
          throw new Error(`[Ollama] Request timed out after ${config.ollama.timeoutMs}ms`);
        }
        throw new Error(`[Ollama] Chat error: ${err.message}`);
      }
    });
  }

  /**
   * Queue stats (for diagnostics / status commands).
   */
  queueStatus() {
    if (!this._queue) return { size: 0, pending: 0 };
    return { size: this._queue.size, pending: this._queue.pending };
  }
}

// Singleton
const ollamaClient = new OllamaClient();
module.exports = ollamaClient;
