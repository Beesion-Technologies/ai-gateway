// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const axios = require('axios');
const IPiiDetector = require('../../../application/ports/security/IPiiDetector.js');
const PiiEntities = require('../../../application/helper/secureData/PiiEntities.js');

/**
 * PresidioPiiDetector — `presidio` Secure Data filter: Microsoft Presidio
 * Analyzer over HTTP (POST {analyzerUrl} { text, language }).
 *
 * One instance = one analyzerUrl serving `languages`. Works both for a single
 * multi-language Presidio (languages: [es, pt, en]) and for one Presidio per
 * language (one filter each). Analyzes once per requested language it serves,
 * in parallel, and returns the union. Native entity types are mapped to
 * canonical ones (PiiEntities.canonical); unmapped types are dropped.
 *
 * Throws when Presidio can't answer — PiiFilterChain applies `required`.
 */
module.exports = class PresidioPiiDetector extends IPiiDetector {

    /**
     * @param {object} opts
     * @param {string} opts.name
     * @param {string} opts.analyzerUrl   - e.g. http://localhost:5002/analyze
     * @param {string[]} opts.languages   - Languages this Presidio has models for.
     * @param {number} [opts.timeoutMs=2000]
     * @param {string[]} [opts.allowList] - Words the NER model must not report (Presidio `allow_list`), on top
     *   of the image's built-in list for the language (blz-ai-presidio). Whole detection, case-insensitive.
     * @param {object} [opts.httpClient=axios] - Injectable for tests.
     */
    constructor({ name = 'presidio', analyzerUrl, languages, timeoutMs = 2000, allowList = [], httpClient = axios } = {}) {
        super();
        if (!analyzerUrl) throw new Error(`[PresidioPiiDetector] filter "${name}": analyzerUrl is required`);
        if (!languages?.length) throw new Error(`[PresidioPiiDetector] filter "${name}": languages is required`);
        this._name = name;
        this._analyzerUrl = analyzerUrl;
        this._languages = languages;
        this._timeoutMs = timeoutMs;
        // Presidio's regex mode uses search(): anchor each word so "Ela" never drops "Rafaela".
        this._allowList = allowList.map(w => `^${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
        this._http = httpClient;
    }

    get name() { return this._name; }

    async analyze(text, { languages } = {}) {
        if (!text || typeof text !== 'string') return [];
        const targets = languages?.length ? this._languages.filter(l => languages.includes(l)) : this._languages;
        const results = await Promise.all(targets.map(language => this._analyzeIn(text, language)));
        return results.flat();
    }

    async _analyzeIn(text, language) {
        const body = this._allowList.length ? { text, language, allow_list: this._allowList, allow_list_match: 'regex' } : { text, language };
        const { data } = await this._http.post(this._analyzerUrl, body, { timeout: this._timeoutMs });
        if (!Array.isArray(data)) throw new Error(`[PresidioPiiDetector] filter "${this._name}": unexpected response from ${this._analyzerUrl}`);
        return data
            .map(r => ({ entity: PiiEntities.canonical(r.entity_type), start: r.start, end: r.end, score: r.score, filter: this._name, language }))
            .filter(d => d.entity && Number.isInteger(d.start) && Number.isInteger(d.end) && d.end > d.start);
    }
};
