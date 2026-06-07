'use strict';

const { EventEmitter } = require('events');
const logger = require('../utils/logger');

/**
 * EventBus — central nervous system of Nera.
 *
 * All modules communicate through events instead of direct imports,
 * which keeps the architecture clean and extensible.
 *
 * Core events:
 *  system:ready             — all engines initialized, bot active
 *  system:shutdown          — graceful shutdown requested
 *
 *  wa:connected             — WhatsApp connection established
 *  wa:disconnected          — WhatsApp connection lost
 *  wa:reconnecting          — reconnect attempt in progress
 *
 *  message:incoming         — new message received { msg, chatId, sender, isGroup, isOwner }
 *  message:outgoing         — bot sent a message { chatId, content, msgId }
 *
 *  owner:resolved           — owner validated { ownerIds }
 *  owner:resolution_failed  — owner could not be verified
 *
 *  ollama:ready             — model validated and responding
 *  ollama:failed            — model unavailable
 *
 *  personality:updated      — personality profile changed { scope, profile }
 *  memory:written           — a memory event was committed { layer, key }
 *
 *  command:received         — a command was parsed { command, args, sender, chatId }
 */
class EventBus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(50);
  }

  /**
   * Emit with structured logging.
   */
  emit(event, ...args) {
    logger.debug({ event, argsCount: args.length }, `[EventBus] emit → ${event}`);
    return super.emit(event, ...args);
  }

  /**
   * One-shot listener that also logs when it fires.
   */
  once(event, listener) {
    const wrapped = (...args) => {
      logger.debug({ event }, `[EventBus] once fired → ${event}`);
      listener(...args);
    };
    return super.once(event, wrapped);
  }
}

// Singleton
const bus = new EventBus();

module.exports = bus;
