// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// With output rules, the last HOLD characters are never released yet: an
// entity the model is still writing (a card number, an IBAN with spaces) is
// at most that long, so it is complete before any cut can reach it.
const HOLD = 80;

/**
 * SecureDataStreamRestorer — SecureDataGuard.restore() for a streamed reply.
 *
 * The reply arrives in arbitrary pieces, but a substitute (`<EMAIL_ADDRESS_1>`,
 * a REPLACE surrogate like "Laura Gómez") or a secret the model generates can
 * be split across two of them. So text is only released at safe boundaries:
 *
 * - No output rule in effect (or monitor mode): released up to the last
 *   whitespace, holding back any tail that could still be the start of a
 *   multi-word substitute, and rehydrated on the way out (enforce only — in
 *   monitor the LLM already saw the real values).
 * - Output rules in effect: a sliding window. Everything but the last HOLD
 *   characters can be released, cut at a whitespace that no output hit
 *   crosses; a hit that reaches the end of what has arrived (e.g. a private
 *   key block still open) holds everything from its start. The released
 *   piece goes through the full restore() (MASK/BLOCK, audit, rehydration).
 *
 * Tool calls are only restored once complete, in finish().
 *
 * One instance per streamed call, created by SecureDataGuard.streamRestorer().
 */
module.exports = class SecureDataStreamRestorer {

    /**
     * @param {object} guard   - SecureDataGuard (its restore() does the actual work).
     * @param {object|null} session - From protect(); null = protection off (pass-through).
     */
    constructor(guard, session) {
        this._guard = guard;
        this._session = session;
        this._pending = '';
        this._emitted = '';
        const policy = session?.runtime.policy;
        this._enforce = policy?.mode === 'enforce';
        this._checked = !!policy && policy.rules.output.some(r => r.action !== 'ALLOW');
        this._matchParts = policy?.replace.person.matchParts ?? true;
        // Multi-word substitutes (REPLACE surrogates) — the only ones a whitespace cut can split.
        this._spaced = session ? session.vault.substitutes().filter(s => /\s/.test(s)) : [];
    }

    /**
     * Whether tool-call argument deltas can reach the client as they arrive: only
     * with protection off — otherwise they carry substitutes, and the arguments are
     * restored whole in finish().
     */
    passesToolDeltas() {
        return !this._session;
    }

    /**
     * @param {string} text - Next piece of the reply, as the provider sent it.
     * @returns {Promise<string>} Restored text safe to send to the client now (may be '').
     */
    async push(text) {
        if (!this._session) return this._out(text);
        this._pending += text;
        return this._checked ? this._releaseChecked(false) : this._releaseWords(false);
    }

    /**
     * @param {object} response - The provider's final normalized response (LlmProvider outputSchema).
     * @returns {Promise<{ text: string, response: object }>} The remaining restored text, and the
     *   final response as the client must see it: `message` is exactly the text streamed so far
     *   (or null if none), `toolCalls[].input` restored.
     */
    async finish(response) {
        if (!this._session) return { text: '', response: { ...response, message: this._emitted || response.message } };
        const text = this._checked ? await this._releaseChecked(true) : await this._releaseWords(true);
        let toolCalls = response.toolCalls ?? [];
        if (toolCalls.length) {
            const restored = await this._guard.restore({ ...response, message: null }, this._session);
            toolCalls = restored.response.toolCalls;
        }
        return { text, response: { ...response, message: this._emitted || null, toolCalls } };
    }

    async _releaseWords(final) {
        const cut = final ? this._pending.length : this._safeWordCut(this._pending);
        if (!cut) return '';
        const piece = this._pending.slice(0, cut);
        this._pending = this._pending.slice(cut);
        return this._out(this._enforce ? this._session.vault.rehydrate(piece, { matchParts: this._matchParts }) : piece);
    }

    async _releaseChecked(final) {
        let cut = this._pending.length;
        if (!final) {
            if (this._pending.length <= HOLD) return '';
            cut = this._safeWordCut(this._pending.slice(0, this._pending.length - HOLD));
            if (!cut) return '';
            const hits = await this._guard.outputHits(this._pending, this._session);
            const contentEnd = this._pending.trimEnd().length;
            for (let moved = true; moved && cut > 0;) {
                moved = false;
                for (const h of hits) {
                    if (h.start < cut && (h.end > cut || h.end >= contentEnd)) { cut = this._safeWordCut(this._pending.slice(0, h.start)); moved = true; }
                }
            }
            if (!cut) return '';
        }
        const piece = this._pending.slice(0, cut);
        this._pending = this._pending.slice(cut);
        const { response } = await this._guard.restore({ message: piece, toolCalls: [], stopReason: 'end_turn', usage: {}, latency: 0 }, this._session);
        return this._out(response.message ?? '');
    }

    /** Index up to which `text` can be released: its last whitespace, minus a possible substitute start. */
    _safeWordCut(text) {
        let cut = Math.max(text.lastIndexOf(' '), text.lastIndexOf('\n'), text.lastIndexOf('\t')) + 1;
        for (const s of this._spaced) {
            for (let i = 0; i < cut; i++) {
                const tail = text.slice(i, cut);
                if (tail.length < s.length && s.startsWith(tail) && (i === 0 || /\s/.test(text[i - 1]))) { cut = i; break; }
            }
        }
        return cut;
    }

    _out(text) {
        this._emitted += text;
        return text;
    }
};
