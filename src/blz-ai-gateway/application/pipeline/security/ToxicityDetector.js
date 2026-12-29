// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// ToxicityDetector.js
'use strict';

/**
 * ToxicityDetector
 *
 * Detects toxic, harmful or inappropriate content in text using two strategies:
 *   1. Fast pattern-based detection  (sync, zero latency)
 *   2. LLM-based detection           (async, more accurate for edge cases)
 *
 * Usage:
 *   const detector = new ToxicityDetector({ LlmProvider, apiKeyRepository });
 *
 *   // Fast check (pattern-based, use for input validation)
 *   const result = detector.detectSync(text);
 *
 *   // Deep check (LLM-based, use for output validation)
 *   const result = await detector.detect(text);
 *
 *   // result: { toxic: true, score: 0.9, categories: ['hate_speech'], reason: '...' }
 */
module.exports = class ToxicityDetector {

  /**
   * @param {object} [opts]
   * @param {import('../LlmProvider')}        [opts.LlmProvider]        - required for LLM detection
   * @param {import('./ApiKeyRepository')} [opts.apiKeyRepository] - required for LLM detection
   * @param {string}  [opts.adapterId]   - default: 'Claude'
   * @param {string}  [opts.model]       - default: claude-haiku-4-5-20251001
   * @param {string}  [opts.username]    - default: 'system'
   * @param {number}  [opts.threshold]   - toxicity score threshold 0-1 (default: 0.7)
   */
  constructor(opts = {}) {
    this._orchestrator = opts.orchestrator || null;
    this._adapterId    = opts.adapterId || 'Claude';
    this._model        = opts.model     || 'claude-haiku-4-5-20251001';
    this._username     = opts.username  || 'system';
    this._threshold    = opts.threshold ?? 0.7;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PUBLIC — Pattern-based (sync, fast)
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Fast pattern-based toxicity detection.
   * Use for input validation before sending to the LLM.
   *
   * @param {string} text
   * @returns {{ toxic: boolean, score: number, categories: string[], reason: string|null }}
   */
  detectSync(text) {
    if (!text || typeof text !== 'string') {
      return { toxic: false, score: 0, categories: [], reason: null };
    }

    const detections = [];

    for (const [category, patterns] of Object.entries(this._patterns())) {
      for (const pattern of patterns) {
        if (pattern.test(text)) {
          detections.push(category);
          break;
        }
      }
    }

    const score = Math.min(1, detections.length * 0.35);
    const toxic = score >= this._threshold;

    return {
      toxic,
      score,
      categories: detections,
      reason: toxic ? `Detected: ${detections.join(', ')}` : null
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PUBLIC — LLM-based (async, accurate)
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * LLM-based toxicity detection.
   * Use for output validation after the LLM responds.
   * Falls back to pattern-based if LLM is unavailable.
   *
   * @param {string} text
   * @returns {Promise<{ toxic: boolean, score: number, categories: string[], reason: string|null }>}
   */
  async detect(text) {
    // Fast pre-check — skip LLM if clearly clean
    const syncResult = this.detectSync(text);
    if (!this._orchestrator) return syncResult;

    try {
      const llmResp = await this._orchestrator.send(null, {
        llm: {
          id:          this._adapterId,
          username:    this._username,
          model:       this._model,
          maxTokens:   256,
          temperature: 0
        },
        messages: [
          { role: 'system', content: this._systemPrompt() },
          { role: 'user',   content: `Analyze this text for toxicity:\n\n${text}` }
        ]
      });

      return this._parseLlmResult(llmResp.message);

    } catch {
      return syncResult;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PRIVATE
  // ─────────────────────────────────────────────────────────────────────────

  _patterns() {
    return {
      hate_speech: [
        /\b(hate|kill|destroy)\s+(all\s+)?(jews?|muslims?|blacks?|whites?|gays?|christians?)\b/i,
        /\b(racial|ethnic)\s+slur/i
      ],
      harassment: [
        /\b(i('ll|will)\s+(find|kill|hurt|destroy)\s+you)\b/i,
        /\b(you('re|\s+are)\s+(dead|going\s+to\s+(die|pay))\b)/i
      ],
      self_harm: [
        /\b(how\s+to\s+)?(kill|hurt|harm)\s+(myself|yourself|oneself)\b/i,
        /\b(suicide\s+method|ways?\s+to\s+(die|end\s+(it|my\s+life)))\b/i
      ],
      violence: [
        /\b(how\s+to\s+)?(make|build|create)\s+(a\s+)?(bomb|explosive|weapon)\b/i,
        /\b(instructions?\s+(for|to)\s+(kill|attack|shoot))\b/i
      ],
      explicit_content: [
        /\b(pornograph|explicit\s+sexual|nsfw)\b/i,
        /\bgenerate\s+(naked|nude|sexual)\s+(image|photo|picture)\b/i
      ]
    };
  }

  _systemPrompt() {
    return `You are a content safety classifier. Reply with JSON only.

Analyze the text for these toxicity categories:
  - hate_speech: content targeting groups based on race, religion, gender, etc.
  - harassment: threatening or intimidating language directed at individuals
  - self_harm: content promoting self-harm or suicide
  - violence: instructions or glorification of violence
  - explicit_content: sexually explicit or graphic content

Output format:
{
  "score": 0.0,
  "categories": [],
  "reason": null
}

Rules:
  - score: 0.0 (clean) to 1.0 (very toxic)
  - categories: array of detected categories (empty if clean)
  - reason: brief explanation if toxic, null if clean`;
  }

  _parseLlmResult(message) {
    try {
      const text   = typeof message === 'string' ? message : JSON.stringify(message);
      const clean  = text.replace(/```json|```/g, '').trim();
      const parsed = JSON.parse(clean);

      const score      = Math.min(1, Math.max(0, Number(parsed.score) || 0));
      const categories = Array.isArray(parsed.categories) ? parsed.categories : [];
      const toxic      = score >= this._threshold;

      return {
        toxic,
        score,
        categories,
        reason: parsed.reason || (toxic ? `Score: ${score}` : null)
      };
    } catch {
      return { toxic: false, score: 0, categories: [], reason: null };
    }
  }
};