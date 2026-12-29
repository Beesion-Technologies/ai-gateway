// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * PiiRedactor — applies MASK / ANONYMIZE / REPLACE to one text, given its
 * already-resolved (disjoint) hits.
 *
 * Substitutes are computed PERSON-first, so an email belonging to a person
 * replaced in the same text can reuse that person's surrogate name; the string
 * itself is then rewritten right-to-left so earlier offsets stay valid.
 */
module.exports = class PiiRedactor {

    /**
     * @param {string} text
     * @param {Array<{ start, end, entity, rule: { action } }>} hits - Disjoint (see SpanResolver).
     * @param {object} ctx
     * @param {import('./TokenVault')} ctx.vault
     * @param {object} [ctx.surrogateGenerator] - ISurrogateGenerator, required for REPLACE.
     * @param {string} [ctx.scopeId]
     * @param {string} [ctx.locale]   - Dictionary locale for REPLACE (e.g. 'pt-BR').
     * @param {boolean} [ctx.matchParts=true] - Register PERSON name parts for rehydration.
     * @returns {string}
     */
    static apply(text, hits, { vault, surrogateGenerator = null, scopeId = null, locale = null, matchParts = true } = {}) {
        if (!hits?.length) return text;

        const order = [...hits].sort((a, b) => (a.entity === 'PERSON' ? 0 : 1) - (b.entity === 'PERSON' ? 0 : 1));
        const substitutes = new Map(); // hit → substitute
        for (const hit of order) {
            const real = text.slice(hit.start, hit.end);
            substitutes.set(hit, PiiRedactor._substitute(hit, real, text, { vault, surrogateGenerator, scopeId, locale, matchParts }));
        }

        let out = text;
        for (const hit of [...hits].sort((a, b) => b.start - a.start)) {
            out = out.slice(0, hit.start) + substitutes.get(hit) + out.slice(hit.end);
        }
        return out;
    }

    static _substitute(hit, real, text, { vault, surrogateGenerator, scopeId, locale, matchParts }) {
        switch (hit.rule.action) {
            case 'MASK':
            case 'BLOCK': // never reaches the LLM (the guard throws first) — masked defensively
                return `<${hit.entity}>`;
            case 'ANONYMIZE':
                return vault.tokenFor(hit.entity, real);
            case 'REPLACE': {
                if (!surrogateGenerator?.supports(hit.entity)) return vault.tokenFor(hit.entity, real);
                const persons = vault.entries().filter(e => e.entity === 'PERSON' && e.kind === 'surrogate');
                const surrogate = vault.surrogateFor(hit.entity, real,
                    attempt => surrogateGenerator.generate(hit.entity, real, { scopeId, attempt, locale, persons }),
                    text);
                if (hit.entity === 'PERSON' && matchParts) PiiRedactor._registerParts(vault, surrogate, real);
                return surrogate;
            }
            default:
                return real;
        }
    }

    static _registerParts(vault, surrogate, real) {
        const s = surrogate.split(/\s+/), r = real.split(/\s+/);
        if (s.length !== r.length || s.length < 2) return;
        s.forEach((part, i) => vault.addPart(part, r[i]));
    }
};
