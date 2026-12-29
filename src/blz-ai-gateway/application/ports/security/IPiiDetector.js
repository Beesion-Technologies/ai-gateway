// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * IPiiDetector — port implemented by every Secure Data filter (regex,
 * presidio, or a custom one registered via GatewayFactory.register('piiFilter', …)).
 */
module.exports = class IPiiDetector {

    /** @returns {string} Filter name (unique, from config). */
    get name() { throw new Error('not implemented'); }

    /**
     * @param {string} text
     * @param {{ languages?: string[] }} [opts] - Languages to analyze in. A
     *   language-specific filter analyzes only the ones it serves.
     * @returns {Promise<Array<{ entity: string, start: number, end: number, score: number, filter: string, language?: string }>>}
     *   `entity` ALWAYS a canonical name (see PiiEntities); unknown types are dropped.
     * @throws {Error} When the filter cannot answer (timeout, 5xx…) — PiiFilterChain
     *   applies the filter's `required` flag.
     */
    async analyze(text, opts) { throw new Error('not implemented'); }
};
