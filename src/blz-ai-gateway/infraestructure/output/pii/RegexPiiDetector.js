// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IPiiDetector = require('../../../application/ports/security/IPiiDetector.js');
const BUILTIN_PATTERNS = require('./regex/patterns.js');

/**
 * RegexPiiDetector — `regex` Secure Data filter. Runs inside the gateway, no
 * dependencies: fixed-format data (email, phone, card, IBAN, IP, government
 * IDs of AR/ES/BR/PT/US, API keys, secrets) plus config-defined customPatterns.
 * Cannot detect PERSON/LOCATION/NRP — those need a NER filter (presidio).
 *
 * Language-agnostic: ignores opts.languages.
 */
module.exports = class RegexPiiDetector extends IPiiDetector {

    /**
     * @param {object} [opts]
     * @param {string} [opts.name='regex']
     * @param {Array<{ entity, pattern, score?, flags? }>} [opts.customPatterns]
     */
    constructor({ name = 'regex', customPatterns = [] } = {}) {
        super();
        this._name = name;
        this._patterns = [
            ...BUILTIN_PATTERNS,
            ...customPatterns.map(p => ({
                entity: p.entity,
                score: p.score ?? 0.9,
                regex: new RegExp(p.pattern, [...new Set(`${p.flags ?? ''}g`)].join('')),
            })),
        ];
    }

    get name() { return this._name; }

    async analyze(text) {
        if (!text || typeof text !== 'string') return [];
        const detections = [];
        for (const { entity, score, regex, validate, group } of this._patterns) {
            for (const m of text.matchAll(regex)) {
                const [start, end] = group ? (m.indices?.[group] ?? []) : [m.index, m.index + m[0].length];
                if (start === undefined || end <= start) continue;
                const value = text.slice(start, end);
                if (validate && !validate(value)) continue;
                detections.push({ entity, start, end, score, filter: this._name });
            }
        }
        return detections;
    }
};
