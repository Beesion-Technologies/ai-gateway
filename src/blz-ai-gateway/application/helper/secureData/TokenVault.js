// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const MAX_SURROGATE_ATTEMPTS = 20;

function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * TokenVault — per-scope (task or single call) bidirectional map between real
 * values and their reversible substitutes: tokens (ANONYMIZE, `<EMAIL_ADDRESS_1>`)
 * or realistic surrogates (REPLACE, `martin.gomez@example.com`).
 *
 * Guarantees: the same real value always maps to the same substitute within
 * the scope; two different real values never share a substitute.
 *
 * Holds plaintext personal data — never persisted as-is: SecureDataGuard
 * encrypts serialize()'s output before handing it to the vault repository.
 */
module.exports = class TokenVault {

    /**
     * @param {object} [opts]
     * @param {string} [opts.tokenFormat='<{entity}_{index}>']
     * @param {object} [state] - Output of a previous serialize().
     */
    constructor({ tokenFormat = '<{entity}_{index}>' } = {}, state = null) {
        this._tokenFormat = tokenFormat;
        this._bySubstitute = new Map(state?.entries ?? []);   // substitute → { real, entity, kind }
        this._byReal = new Map();                              // `${entity}\0${real}` → substitute
        this._counters = { ...(state?.counters ?? {}) };       // entity → last token index
        this._parts = new Map(state?.parts ?? []);             // surrogate name part → real part | null (ambiguous)
        for (const [substitute, e] of this._bySubstitute) this._byReal.set(this._realKey(e.entity, e.real), substitute);
        this._dirty = false;
    }

    /** @returns {boolean} Whether new mappings were added since load. */
    get dirty() { return this._dirty; }

    /** @returns {number} */
    get size() { return this._bySubstitute.size; }

    /**
     * @param {string} entity
     * @param {string} real
     * @returns {string} The token for this value (created on first use).
     */
    tokenFor(entity, real) {
        const existing = this._byReal.get(this._realKey(entity, real));
        if (existing) return existing;
        const index = (this._counters[entity] ?? 0) + 1;
        this._counters[entity] = index;
        const token = this._tokenFormat.replace('{entity}', entity).replace('{index}', String(index));
        this._add(token, { real, entity, kind: 'token' });
        return token;
    }

    /**
     * @param {string} entity
     * @param {string} real
     * @param {(attempt: number) => string} generate - Produces a candidate surrogate.
     * @param {string} [originalText=''] - Text being redacted; a surrogate already present in it is rejected.
     * @returns {string} The surrogate for this value (falls back to a token if no unique candidate is found).
     */
    surrogateFor(entity, real, generate, originalText = '') {
        const existing = this._byReal.get(this._realKey(entity, real));
        if (existing) return existing;
        for (let attempt = 0; attempt < MAX_SURROGATE_ATTEMPTS; attempt++) {
            const candidate = generate(attempt);
            if (!candidate || candidate === real) continue;
            if (this._bySubstitute.has(candidate) || originalText.includes(candidate)) continue;
            this._add(candidate, { real, entity, kind: 'surrogate' });
            return candidate;
        }
        return this.tokenFor(entity, real);
    }

    /**
     * Registers a part of a PERSON surrogate (first name / last name) so that
     * "Hola Martín" restores to "Hola Juan". A part that would map to two
     * different real parts is marked ambiguous and never restored.
     *
     * @param {string} surrogatePart
     * @param {string} realPart
     */
    addPart(surrogatePart, realPart) {
        if (!surrogatePart || surrogatePart.length < 2 || surrogatePart === realPart) return;
        if (!this._parts.has(surrogatePart)) {
            this._parts.set(surrogatePart, realPart);
            this._dirty = true;
        } else if (this._parts.get(surrogatePart) !== realPart && this._parts.get(surrogatePart) !== null) {
            this._parts.set(surrogatePart, null);
            this._dirty = true;
        }
    }

    /**
     * @param {string} entity
     * @param {string} real
     * @returns {string|null} Existing substitute for a real value.
     */
    substituteFor(entity, real) {
        return this._byReal.get(this._realKey(entity, real)) ?? null;
    }

    /** @returns {Array<{ substitute: string, real: string, entity: string, kind: string }>} */
    entries() {
        return [...this._bySubstitute].map(([substitute, e]) => ({ substitute, ...e }));
    }

    /** @returns {string[]} Every substitute (full ones and PERSON parts) — excluded from output detection. */
    substitutes() {
        return [...this._bySubstitute.keys(), ...[...this._parts].filter(([, r]) => r !== null).map(([p]) => p)];
    }

    /**
     * Replaces every known substitute in `text` with its real value, in a single
     * pass (longest first, so "Martín Gómez" wins over "Martín").
     *
     * @param {string} text
     * @param {object} [opts]
     * @param {boolean} [opts.matchParts=true] - Also restore PERSON name parts.
     * @returns {string}
     */
    rehydrate(text, { matchParts = true } = {}) {
        if (!text || typeof text !== 'string') return text;
        const map = new Map([...this._bySubstitute].map(([s, e]) => [s, e.real]));
        if (matchParts) {
            for (const [part, real] of this._parts) if (real !== null && !map.has(part)) map.set(part, real);
        }
        if (!map.size) return text;
        const alternatives = [...map.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
        const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives.join('|')})(?![\\p{L}\\p{N}])`, 'gu');
        return text.replace(re, m => map.get(m));
    }

    /** @returns {object} Plain, JSON-serializable state. */
    serialize() {
        return { entries: [...this._bySubstitute], counters: this._counters, parts: [...this._parts] };
    }

    _add(substitute, entry) {
        this._bySubstitute.set(substitute, entry);
        this._byReal.set(this._realKey(entry.entity, entry.real), substitute);
        this._dirty = true;
    }

    _realKey(entity, real) {
        return `${entity}\u0000${real}`;
    }
};
