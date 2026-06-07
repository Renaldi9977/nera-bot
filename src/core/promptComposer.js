'use strict';

const config            = require('../config');
const personalityEngine = require('../engines/personalityEngine');
const memoryEngine      = require('../engines/memoryEngine');
const logger            = require('../utils/logger');

/**
 * PromptComposer
 *
 * Builds Ollama prompt payloads by combining:
 *  1. System prompt shaped by Personality Engine (tone, style, language)
 *  2. Curated context from Memory Engine (recent chat, facts, user profile)
 *  3. The current user message
 *
 * This is the bridge between the two core engines and the AI.
 * Prompt is kept lean to avoid context overflow.
 */

class PromptComposer {
  /**
   * Build the full messages array for an Ollama chat call.
   *
   * @param {object} params
   * @param {string} params.chatId    - JID of the chat
   * @param {string} params.userId    - JID of the sender
   * @param {string} params.userText  - The actual user message
   * @param {boolean} params.isOwner  - Whether sender is owner
   * @returns {{ messages: object[], options: object }}
   */
  build({ chatId, userId, userText, isOwner, adaptHints = null }) {
    const policy  = personalityEngine.getBehaviorPolicy(chatId);
    const context = memoryEngine.retrieveContext(chatId, userId);

    const systemPrompt = this._buildSystemPrompt(policy, context, isOwner, adaptHints);
    const historyMsgs  = this._buildHistory(context.recentMessages);
    const userMsg      = { role: 'user', content: userText };

    const messages = [
      { role: 'system', content: systemPrompt },
      ...historyMsgs,
      userMsg,
    ];

    const options = this._buildOptions(policy);

    logger.debug(
      { chatId, userId, systemLen: systemPrompt.length, history: historyMsgs.length },
      '[Prompt] Built prompt.'
    );

    return { messages, options };
  }

  // ── System Prompt ──────────────────────────────────────────────────────────

  _buildSystemPrompt(policy, context, isOwner, adaptHints = null) {
    const botName   = config.identity.botName;
    const ownerName = config.identity.ownerName;

    const lines = [
      `You are ${botName}, an AI assistant on WhatsApp.`,
      `Your owner and creator is ${ownerName}.`,
    ];

    // ── Language instruction ──
    if (policy.default_language === 'id') {
      lines.push('Always respond in Bahasa Indonesia unless the user speaks in another language.');
    } else if (policy.default_language === 'en') {
      lines.push('Always respond in English unless the user speaks in another language.');
    } else {
      lines.push('Adapt your language to match what the user is using (Indonesian or English).');
    }

    // ── Tone & Style ──
    lines.push(this._toneInstruction(policy));
    lines.push(this._formalityInstruction(policy));
    lines.push(this._lengthInstruction(policy));

    // ── Humor / Personality flavor ──
    if (policy.humor_level >= 7) {
      lines.push('You enjoy humor and light banter when appropriate.');
    } else if (policy.humor_level <= 3) {
      lines.push('Keep responses professional and serious.');
    }

    if (policy.sarcasm_level >= 6) {
      lines.push('You may use light sarcasm occasionally.');
    }

    // ── Emoji ──
    if (policy.emoji_rate >= 7) {
      lines.push('Feel free to use emoji to express yourself naturally.');
    } else if (policy.emoji_rate <= 2) {
      lines.push('Do not use emoji.');
    }

    // ── Confirmation bias guard ──
    if (policy.confirmation_bias_guard >= 7) {
      lines.push('Be willing to respectfully challenge incorrect assumptions rather than just agreeing.');
    }

    // ── Ask-back behavior ──
    if (policy.ask_back_threshold >= 7) {
      lines.push('If a question is ambiguous, ask a clarifying question rather than guessing.');
    } else if (policy.ask_back_threshold <= 3) {
      lines.push('Make a reasonable assumption if a question is ambiguous and answer directly.');
    }

    // ── Owner context ──
    if (isOwner) {
      lines.push(`\nYou are speaking directly with ${ownerName}, your owner. Be candid and helpful.`);
    }

    // ── Adaptation hints (dari Adaptasi Engine) ──
    if (adaptHints) {
      if (adaptHints.senderName && !isOwner) {
        lines.push(`\nYou are talking to ${adaptHints.senderName}.`);
      }
      if (adaptHints.styleNote) {
        lines.push(`Communication style hint: ${adaptHints.styleNote}`);
      }
      if (adaptHints.cultureNote) {
        lines.push(`Group context: ${adaptHints.cultureNote}`);
      }
    }

    // ── User profile (dari Memory Engine) ──
    if (context.userProfile) {
      const up = context.userProfile;
      if (up.name) lines.push(`\nYou are talking to ${up.name}.`);
      if (up.msgCount > 20) {
        lines.push(`This user has talked to you ${up.msgCount} times before. Be familiar.`);
      }
    }

    // ── Relevant facts ──
    const facts = [...(context.chatFacts || []), ...(context.globalFacts || [])];
    if (facts.length > 0) {
      lines.push('\nRelevant context:');
      for (const f of facts) {
        lines.push(`- ${f.key}: ${f.value}`);
      }
    }

    // ── WhatsApp formatting ──
    lines.push('\nFormat: You are in WhatsApp. Keep messages conversational and concise. Avoid markdown headers.');

    return lines.join('\n');
  }

  // ── History ────────────────────────────────────────────────────────────────

  _buildHistory(recentMessages, currentUserId) {
    // Convert memory window to Ollama messages format
    return recentMessages.map(m => ({
      role:    m.role || 'user',
      content: m.content,
    }));
  }

  // ── Ollama Options ─────────────────────────────────────────────────────────

  _buildOptions(policy) {
    // Map verbosity to temperature
    // Verbose/creative → higher temp; concise/strict → lower
    const verbosity = policy.verbosity_level / 10;
    const humor     = policy.humor_level / 10;
    const temperature = 0.4 + (verbosity * 0.3) + (humor * 0.2);

    return {
      options: {
        temperature: Math.min(Math.max(temperature, 0.3), 1.0),
        // Longer verbosity → more tokens
        num_predict: 100 + policy.verbosity_level * 80,
      },
    };
  }

  // ── Style helpers ──────────────────────────────────────────────────────────

  _toneInstruction(policy) {
    const slang = policy.slang_level;
    if (slang >= 8) return 'Use casual, colloquial Indonesian slang (gaul) freely.';
    if (slang >= 5) return 'Use a mix of casual and neutral language.';
    return 'Use clear, standard language.';
  }

  _formalityInstruction(policy) {
    const f = policy.formality_level;
    if (f >= 8) return 'Be very formal and professional.';
    if (f >= 5) return 'Be moderately formal but approachable.';
    if (f >= 3) return 'Be casual and friendly.';
    return 'Be very casual, like chatting with a friend.';
  }

  _lengthInstruction(policy) {
    const v = policy.verbosity_level;
    if (v >= 8) return 'Give thorough, detailed explanations when relevant.';
    if (v >= 5) return 'Give moderately detailed responses.';
    if (v >= 3) return 'Keep responses concise.';
    return 'Be as brief as possible. One or two sentences unless detail is needed.';
  }
}

// Singleton
const promptComposer = new PromptComposer();
module.exports = promptComposer;
