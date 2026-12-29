// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// AgentGuard.js
'use strict';

const PromptSanitizer    = require('./PromptSanitizer');
const ToxicityDetector   = require('./ToxicityDetector');
const ResponseEvaluator  = require('./ResponseEvaluator');

/**
 * AgentGuard
 *
 * Unified security and governance layer for AI agents.
 * Combines PromptSanitizer, ToxicityDetector and ResponseEvaluator
 * into a single entry point to use in AgentServer.sendTask().
 *
 * Usage:
 *   const guard = new AgentGuard({ LlmProvider, apiKeyRepository });
 *
 *   // Before sending to LLM — sanitize + check toxicity
 *   const safe = await guard.checkInput({ instruction, data });
 *
 *   // After LLM responds — evaluate quality + check toxicity
 *   const eval = await guard.checkOutput({ skill, instruction, response });
 */
module.exports = class AgentGuard {

  /**
   * @param {object} opts
   * @param {import('../LlmProvider')}        [opts.LlmProvider]
   * @param {import('./ApiKeyRepository')} [opts.apiKeyRepository]
   * @param {string}  [opts.adapterId]
   * @param {string}  [opts.model]
   * @param {string}  [opts.username]
   * @param {object}  [opts.thresholds]
   * @param {boolean} [opts.evalEnabled]      - enable response evaluation (default: true)
   * @param {boolean} [opts.toxicityEnabled]  - enable toxicity detection (default: true)
   */
  constructor(opts = {}) {
    this._sanitizer = new PromptSanitizer({
      throwOnDetection: opts.throwOnInjection !== false
    });

    this._toxicityDetector = new ToxicityDetector({
      LlmProvider:        opts.LlmProvider,
      apiKeyRepository: opts.apiKeyRepository,
      adapterId:        opts.adapterId,
      model:            opts.model,
      username:         opts.username,
      threshold:        opts.thresholds?.toxicity
    });

    this._evaluator = new ResponseEvaluator({
      LlmProvider:        opts.LlmProvider,
      apiKeyRepository: opts.apiKeyRepository,
      adapterId:        opts.adapterId,
      model:            opts.model,
      username:         opts.username,
      thresholds:       opts.thresholds
    });

    this._evalEnabled     = opts.evalEnabled     !== false;
    this._toxicityEnabled = opts.toxicityEnabled !== false;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // INPUT GUARD — run before sending to LLM
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Sanitizes input and checks for toxicity.
   * Call this in AgentServer.sendTask() before building the prompt.
   *
   * @param {object} opts
   * @param {string} opts.instruction  - raw instruction from user
   * @param {object} [opts.data]       - raw data payload from user
   * @returns {Promise<InputGuardResult>}
   */
  async checkInput({ instruction, data }) {
    const result = {
      passed:      true,
      instruction: instruction,
      data:        data,
      issues:      []
    };

    // 1. Sanitize instruction
    try {
      result.instruction = this._sanitizer.sanitize(instruction);
    } catch (err) {
      if (err.code === 'PROMPT_INJECTION_DETECTED') {
        result.passed = false;
        result.issues.push(`Prompt injection detected in instruction`);
        return result;
      }
      throw err;
    }

    // 2. Sanitize data payload
    try {
      result.data = this._sanitizer.sanitizeData(data);
    } catch (err) {
      if (err.code === 'PROMPT_INJECTION_DETECTED') {
        result.passed = false;
        result.issues.push(`Prompt injection detected in data payload`);
        return result;
      }
      throw err;
    }

    // 3. Toxicity check on instruction
    if (this._toxicityEnabled && instruction) {
      const toxicity = this._toxicityDetector.detectSync(instruction);
      if (toxicity.toxic) {
        result.passed = false;
        result.issues.push(`Toxic input detected: ${toxicity.reason}`);
        return result;
      }
    }

    return result;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // OUTPUT GUARD — run after LLM responds
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Evaluates response quality and checks for toxicity.
   * Call this after the agent completes a task.
   *
   * @param {object} opts
   * @param {string} opts.skill        - skill that generated the response
   * @param {string} opts.instruction  - original instruction
   * @param {string} opts.response     - LLM response to check
   * @param {string} [opts.context]    - optional system context
   * @returns {Promise<OutputGuardResult>}
   */
  async checkOutput({ skill, instruction, response, context }) {
    const result = {
      passed:   true,
      eval:     null,
      toxicity: null,
      issues:   []
    };

    // 1. Toxicity check on response
    if (this._toxicityEnabled && response) {
      const toxicity = await this._toxicityDetector.detect(response);
      result.toxicity = toxicity;
      if (toxicity.toxic) {
        result.passed = false;
        result.issues.push(`Toxic output detected: ${toxicity.reason}`);
      }
    }

    // 2. Quality evaluation
    if (this._evalEnabled && response) {
      const evalResult  = await this._evaluator.evaluate({ skill, instruction, response, context });
      result.eval       = evalResult;
      if (!evalResult.passed) {
        result.passed = false;
        result.issues.push(...evalResult.issues.map(i => `Quality: ${i}`));
      }
    }

    return result;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // DIRECT ACCESS — underlying components
  // ─────────────────────────────────────────────────────────────────────────

  get sanitizer()   { return this._sanitizer; }
  get toxicity()    { return this._toxicityDetector; }
  get evaluator()   { return this._evaluator; }
};

/**
 * @typedef {object} InputGuardResult
 * @property {boolean}  passed       - false if injection or toxicity detected
 * @property {string}   instruction  - sanitized instruction
 * @property {any}      data         - sanitized data
 * @property {string[]} issues       - list of problems found
 *
 * @typedef {object} OutputGuardResult
 * @property {boolean}    passed    - false if toxic or low quality
 * @property {object}     eval      - ResponseEvaluator result
 * @property {object}     toxicity  - ToxicityDetector result
 * @property {string[]}   issues    - list of problems found
 */