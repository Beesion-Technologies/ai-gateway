// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * PiiFilterChain — runs the enabled Secure Data filters over one text, in
 * parallel, and returns the union of their detections.
 *
 * Per filter (from its config block):
 *   - languages: the filter only runs when it serves at least one of the
 *                requested languages (null = serves every language, e.g. regex).
 *   - entities:  detections of other entity types are dropped.
 *   - required:  a failure is reported in `failures` with its flag; whether it
 *                aborts the call is SecureDataGuard's decision (failMode).
 */
module.exports = class PiiFilterChain {

    /**
     * @param {Array<{ filter: import('../../../application/ports/security/IPiiDetector'), languages?: string[]|null, entities?: string[]|null, required?: boolean }>} entries
     */
    constructor(entries) {
        if (!entries?.length) throw new Error('[PiiFilterChain] at least one filter is required');
        this._entries = entries.map(e => ({ languages: null, entities: null, required: true, ...e }));
    }

    /** @returns {string[]} */
    get names() { return this._entries.map(e => e.filter.name); }

    /**
     * @param {string} text
     * @param {{ languages?: string[] }} [opts]
     * @returns {Promise<{ detections: object[], ran: string[], failures: Array<{ filter: string, required: boolean, error: string }> }>}
     */
    async run(text, { languages } = {}) {
        const active = this._entries.filter(e => !e.languages || !languages?.length || e.languages.some(l => languages.includes(l)));
        const settled = await Promise.allSettled(active.map(e => e.filter.analyze(text, { languages })));

        const detections = [], ran = [], failures = [];
        settled.forEach((result, i) => {
            const { filter, entities, required } = active[i];
            if (result.status === 'rejected') {
                failures.push({ filter: filter.name, required, error: result.reason?.message ?? String(result.reason) });
                return;
            }
            ran.push(filter.name);
            for (const d of result.value ?? []) {
                if (!entities || entities.includes(d.entity)) detections.push(d);
            }
        });
        return { detections, ran, failures };
    }
};
