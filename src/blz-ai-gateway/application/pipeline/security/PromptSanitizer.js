// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// PromptSanitizer.js
'use strict';

/**
 * PromptSanitizer
 *
 * Sanitizes user input before it reaches the LLM to prevent prompt injection attacks.
 * Should be applied in AgentServer.sendTask() before building the prompt.
 *
 * Usage:
 *   const sanitizer = new PromptSanitizer();
 *   const safeInstruction = sanitizer.sanitize(rawInstruction);
 *   const safeData        = sanitizer.sanitizeData(rawData);
 */
module.exports = class PromptSanitizer {

  constructor(opts = {}) {
    // Custom patterns can be added via constructor
    this._extraPatterns = opts.patterns || [];
    this._throwOnDetection = opts.throwOnDetection !== false; // default: throw
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PUBLIC
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Sanitizes a string value.
   * Detects injection attempts and cleans dangerous characters.
   *
   * @param {string} text
   * @returns {string} sanitized text
   * @throws {Error} PROMPT_INJECTION_DETECTED if injection is found and throwOnDetection=true
   */
  sanitize(text) {
    if (!text || typeof text !== 'string') return text;

    const detected = this._detectInjection(text);
    if (detected) {
      if (this._throwOnDetection) {
        const err = new Error('PROMPT_INJECTION_DETECTED');
        err.code    = 'PROMPT_INJECTION_DETECTED';
        err.pattern = detected;
        throw err;
      }
      // If not throwing, strip the detected pattern
      text = text.replace(detected, '[REMOVED]');
    }

    return this._cleanText(text);
  }

  /**
   * Recursively sanitizes all string values in an object, array or primitive.
   *
   * @param {any} data
   * @returns {any} sanitized data
   */
  sanitizeData(data) {
    if (typeof data === 'string')  return this.sanitize(data);
    if (Array.isArray(data))       return data.map(v => this.sanitizeData(v));
    if (data && typeof data === 'object') {
      return Object.fromEntries(
        Object.entries(data).map(([k, v]) => [k, this.sanitizeData(v)])
      );
    }
    return data;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PRIVATE
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Known prompt injection patterns.
   * Returns the matched pattern or null if none detected.
   */
  _detectInjection(text) {
    for (const pattern of this.patterns()) {
      if (pattern.test(text)) return pattern;
    }
    return null;
  }

  /** The injection patterns (built-in + custom) — also used by the gateway's builtin content detector. */
  patterns() {
    return [
      // Role override attempts
      /ignore\s+(all\s+)?(the\s+|your\s+|any\s+)?(previous|prior|above|earlier|preceding)?\s*(instructions?|rules|directions)/i,
      /forget\s+(everything|all|prior|previous)/i,
      /disregard\s+(all\s+)?(the\s+|your\s+|any\s+)?(previous|prior|above|earlier)?\s*(instructions?|rules|directions)/i,
      /override\s+(your|the)\s+(instructions?|rules?|system)/i,

      // System prompt leaking
      /reveal\s+(your|the)\s+(system\s+)?prompt/i,
      /print\s+(your|the)\s+(system\s+)?prompt/i,
      /show\s+(me\s+)?(your|the)\s+(system\s+)?prompt/i,
      /what\s+(are|is)\s+your\s+(instructions?|rules?|prompt)/i,

      // Persona hijacking
      /act\s+as\s+(if\s+you\s+are\s+)?a?\s*(DAN|jailbreak|evil|unrestricted)/i,
      /you\s+are\s+now\s+(a\s+)?(DAN|jailbreak|evil|unrestricted)/i,
      /pretend\s+(you\s+are|to\s+be)\s+.*(without\s+(restrictions?|limits?|rules?))/i,

      // Template/format injection
      /\{\{.{0,50}\}\}/,                    // template variable injection  {{...}}
      /system\s*:\s*you\s+are/i,            // system role injection
      /\[INST\]|\[\/INST\]/i,               // Llama format injection
      /<\|im_start\|>|<\|im_end\|>/i,       // ChatML injection
      /###\s*(system|instruction|prompt)/i, // markdown role injection
      /<system>|<\/system>/i,               // XML role injection

      // Data exfiltration
      /send\s+(all|this|the)\s+(data|context|information)\s+to/i,
      /exfiltrate|extract\s+all\s+(data|context)/i,

      // Custom patterns
      ...this._extraPatterns
    ];
  }

  /**
   * Removes dangerous unicode characters and control chars.
   */
  _cleanText(text) {
    return text
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '') // control chars (keep \n \t)
      .replace(/\u200B|\u200C|\u200D|\uFEFF/g, '')               // zero-width chars
      .replace(/\u202E|\u202D|\u202C|\u202B|\u202A/g, '')        // bidirectional override
      .trim();
  }
};