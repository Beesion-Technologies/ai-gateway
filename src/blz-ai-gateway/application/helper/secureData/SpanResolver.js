// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * SpanResolver — turns possibly-overlapping hits into disjoint ones.
 *
 * Hits are detections that already passed their rule's threshold, so every
 * one of them covers sensitive text. Overlapping hits are merged into a single
 * span covering their union (never leaving part of a value visible), and the
 * merged span keeps the entity/rule of its longest member (ties → higher score).
 * e.g. PERSON "juan" inside EMAIL_ADDRESS "juan.perez@acme.com" → one EMAIL_ADDRESS span.
 */
module.exports = class SpanResolver {

    /**
     * @param {Array<{ start: number, end: number, score: number }>} hits
     * @returns {Array} Disjoint hits sorted by start.
     */
    static resolve(hits) {
        const sorted = [...hits].filter(h => h.end > h.start).sort((a, b) => a.start - b.start || b.end - a.end);
        const clusters = [];
        for (const hit of sorted) {
            const last = clusters[clusters.length - 1];
            if (last && hit.start < last.end) {
                last.end = Math.max(last.end, hit.end);
                last.members.push(hit);
            } else {
                clusters.push({ start: hit.start, end: hit.end, members: [hit] });
            }
        }
        return clusters.map(({ start, end, members }) => {
            const lead = members.reduce((best, h) => {
                const bl = best.end - best.start, hl = h.end - h.start;
                return hl > bl || (hl === bl && h.score > best.score) ? h : best;
            });
            return { ...lead, start, end };
        });
    }
};
