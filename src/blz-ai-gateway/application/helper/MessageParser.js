// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const yaml = require('js-yaml'); // npm install js-yaml

module.exports = class MessageParser {

  /**
   * Parse a raw AI message and extract the desired format.
   * @param {string} message - Raw message from AI response
   * @param {'json' | 'yaml' | 'text'} targetFormat - What you want to extract
   * @returns {{ success: boolean, data: any, raw: string, error?: string }}
   */
  parse(message, targetFormat = 'text') {
    const strategies = {
      json: this._parseJson,
      yaml: this._parseYaml,
      text: this._parseText,
    };

    const strategy = strategies[targetFormat];
    if (!strategy) {
      return { success: false, data: null, raw: message, error: `Unknown format: "${targetFormat}". Use 'json', 'yaml' or 'text'.` };
    }

    return strategy.call(this, message);
  }

  // ─── JSON ────────────────────────────────────────────────────────────────────
  /**
   * @param {*} message 
   * @returns
   * @private 
   */
  _parseJson(message) {
    const attempts = [
      // 1. Fenced ```json ... ``` (explicit intent — highest priority)
      () => this._extractFenced(message, 'json'),
      // 2. Already clean JSON
      () => message.trim(),
      // 3. Fenced ``` ... ``` (no language tag)
      () => this._extractFenced(message, ''),
      // 4. First { ... } or [ ... ] block found in the text
      () => this._extractFirstJsonBlock(message),
    ];

    for (const attempt of attempts) {
      try {
        const candidate = attempt();
        if (!candidate) continue;
        const data = JSON.parse(candidate);
        return { success: true, data, raw: candidate };
      } catch (_) {
        // try next strategy
      }
    }

    return {
      success: false,
      data: null,
      raw: message,
      error: 'Could not extract valid JSON from message.',
    };
  }

  // ─── YAML ────────────────────────────────────────────────────────────────────

  /**
   * @param {*} message 
   * @returns
   * @private 
   */
  _parseYaml(message) {
    const attempts = [
      // 1. Fenced ```yaml ... ```
      () => this._extractFenced(message, 'yaml'),
      // 2. Fenced ```yml ... ```
      () => this._extractFenced(message, 'yml'),
      // 3. Fenced ``` ... ```
      () => this._extractFenced(message, ''),
      // 4. Raw message
      () => message.trim(),
    ];

    for (const attempt of attempts) {
      try {
        const candidate = attempt();
        if (!candidate) continue;
        const data = yaml.load(candidate);
        if (data && typeof data === 'object') {
          return { success: true, data, raw: candidate };
        }
      } catch (_) {
        // try next strategy
      }
    }

    return {
      success: false,
      data: null,
      raw: message,
      error: 'Could not extract valid YAML from message.',
    };
  }

  // ─── TEXT ────────────────────────────────────────────────────────────────────

  /**
   * @param {*} message 
   * @returns
   * @private 
   */
  _parseText(message) {
    const attempts = [
      // 1. Any fenced block (return its inner content as plain text)
      () => this._extractFenced(message, null),
      // 2. Raw trimmed message
      () => message.trim(),
    ];

    for (const attempt of attempts) {
      const candidate = attempt();
      if (candidate) {
        return { success: true, data: candidate, raw: candidate };
      }
    }

    return { success: false, data: null, raw: message, error: 'Empty message.' };
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  /**
   * Extract content from a fenced code block.
   * @param {string} message
   * @param {string|null} lang - language tag to match ('json', 'yaml', '' for no tag, null for any)
   */
  _extractFenced(message, lang) {
    let pattern;
    if (lang === null) {
      // match any fenced block
      pattern = /```(?:\w+)?\s*\n([\s\S]*?)```/;
    } else if (lang === '') {
      // match fenced block with NO language tag
      pattern = /^```\s*\n([\s\S]*?)```/m;
    } else {
      // match specific language tag
      pattern = new RegExp('```' + lang + '\\s*\\n([\\s\\S]*?)```', 'i');
    }

    const match = message.match(pattern);
    return match ? match[1].trim() : null;
  }

  /**
   * Find the first JSON object {} or array [] in the text.
   */
  _extractFirstJsonBlock(message) {
    const objCandidate = this._extractBalanced(message, '{', '}');
    const arrCandidate = this._extractBalanced(message, '[', ']');

    if (!objCandidate && !arrCandidate) return null;
    if (!objCandidate) return arrCandidate.text;
    if (!arrCandidate) return objCandidate.text;
    return objCandidate.start <= arrCandidate.start ? objCandidate.text : arrCandidate.text;
  }

  /**
   * Scan for a balanced, string-aware bracket pair starting at the earliest
   * `open` char that actually closes. Prose before/after the JSON (which may
   * contain its own unmatched or unrelated brackets) is ignored — unlike a
   * greedy first-to-last regex, this stops at the real matching close.
   */
  _extractBalanced(message, open, close) {
    let searchFrom = 0;
    // Each attempt may read the whole message: a reply full of unclosed brackets is not worth trying them all.
    for (let attempts = 0; attempts < 50; attempts++) {
      const start = message.indexOf(open, searchFrom);
      if (start === -1) return null;
      const end = this._findMatchingBracket(message, start, open, close);
      if (end !== -1) return { start, text: message.slice(start, end + 1) };
      searchFrom = start + 1;
    }
    return null;
  }

  /**
   * @private
   */
  _findMatchingBracket(message, start, open, close) {
    let depth = 0;
    let inString = false;
    let escapeNext = false;

    for (let i = start; i < message.length; i++) {
      const ch = message[i];
      if (escapeNext) {
        escapeNext = false;
        continue;
      }
      if (inString) {
        if (ch === '\\') escapeNext = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }
}


// ─── Usage examples ──────────────────────────────────────────────────────────
//
// const MessageParser = require('./MessageParser');
// const parser = new MessageParser();
//
// // JSON wrapped in ```json ... ```
// const result = parser.parse(sendResponse.message, 'json');
// if (result.success) {
//   const generatedModel = result.data;
// } else {
//   console.error(result.error, result.raw);
// }
//
// // YAML wrapped in ```yaml ... ```
// const result = parser.parse(sendResponse.message, 'yaml');
//
// // Plain text (strips fences if present)
// const result = parser.parse(sendResponse.message, 'text');