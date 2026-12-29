// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const GatewayError = require('../../helper/GatewayError.js');
const ConversationWindow = require('./ConversationWindow.js');
const log = require('../../helper/Log.js').get('ConversationMemory');

const SAFE_ID = /^[A-Za-z0-9._:@-]{1,128}$/;

/**
 * ConversationMemoryStage — server-side conversation memory for the stateless chat routes
 * (`/v1/chat/completions`, `/v1/messages`, `/v1/responses`, `/llm/call`), the replacement of
 * ai-gateway's `useMemory` + `sessionId` + `parentSessionId` + `topK`.
 *
 * Off for a call unless its request carries the gateway extension
 *   memory: { sessionId, parentSessionId?, topK?, store? }
 * (`store: false` reads the history but doesn't save the turn — e.g. an evaluation that replays a
 * real conversation must not become part of it; `topK: 0` saves without reading)
 * (body field `memory`, or the headers X-Session-Id / X-Parent-Session-Id / X-Memory-Top-K,
 * set by the inbound adapters). Then:
 *  - before: the last `topK` stored messages of the session (chronological, without unpaired
 *    tool calls — ConversationWindow) go after the request's leading system messages and before
 *    the caller's new messages. The caller sends only the new turn, as with ai-gateway.
 *  - The Secure Data vault of the call is scoped to the session (ctx.vaultScope), so every turn
 *    gets the same substitutes for the same values and the whole window is protected again on
 *    every call — the provider never sees a real value, from history or not.
 *  - after: the new messages + the assistant's reply (tool calls included) are appended. System
 *    messages are never stored (wherever the caller puts them) and never come back from the store.
 *
 * A session belongs to the caller who created it: the store key is username + sessionId, so
 * another user (or tenant) naming the same sessionId gets a different conversation.
 * Stored messages are encrypted at rest with the gateway cipher (AES-256-GCM) when a secret is
 * configured. `sessionId`/`parentSessionId` go to the usage record (cost per conversation).
 * Store down: failMode open (default) → the call goes on without history and the turn isn't
 * saved (logged, metric); closed → 503 MEMORY_UNAVAILABLE.
 */
module.exports = class ConversationMemoryStage {

    /**
     * @param {object} deps
     * @param {object} deps.repository - IConversationMemoryRepository: append(entries), last(key, n), deleteByUser(username)
     * @param {object} [deps.cipher]   - encrypt/decrypt (AesCipher / LayeredCipher)
     * @param {number} [deps.defaultTopK=20]
     * @param {number} [deps.maxTopK=200]
     * @param {'open'|'closed'} [deps.failMode='open']
     * @param {object} [deps.telemetry]
     */
    constructor({ repository, cipher = null, defaultTopK = 20, maxTopK = 200, failMode = 'open', telemetry = null, now = Date.now }) {
        if (!repository) throw new Error('[ConversationMemoryStage] repository is required');
        this.name = 'memory';
        this._repo = repository;
        this._cipher = cipher;
        this._defaultTopK = defaultTopK;
        this._maxTopK = maxTopK;
        this._failMode = failMode === 'closed' ? 'closed' : 'open';
        this._telemetry = telemetry;
        this._now = now;
        this._seq = 0;
    }

    /** Validates the `memory` extension of a request. @returns {{ sessionId, parentSessionId, topK, store }|null} */
    parse(memory) {
        if (memory === undefined || memory === null || memory === false) return null;
        if (typeof memory !== 'object') throw new GatewayError(400, 'INVALID_MEMORY', 'memory must be an object { sessionId, parentSessionId?, topK? }');
        const { sessionId, parentSessionId = null } = memory;
        if (typeof sessionId !== 'string' || !SAFE_ID.test(sessionId)) throw new GatewayError(400, 'INVALID_MEMORY', 'memory.sessionId must match [A-Za-z0-9._:@-]{1,128}');
        if (parentSessionId !== null && (typeof parentSessionId !== 'string' || !SAFE_ID.test(parentSessionId))) throw new GatewayError(400, 'INVALID_MEMORY', 'memory.parentSessionId must match [A-Za-z0-9._:@-]{1,128}');
        let topK = memory.topK ?? this._defaultTopK;
        if (!Number.isInteger(topK) || topK < 0) throw new GatewayError(400, 'INVALID_MEMORY', 'memory.topK must be a non-negative integer');
        topK = Math.min(topK, this._maxTopK);
        const store = memory.store ?? true;
        if (typeof store !== 'boolean') throw new GatewayError(400, 'INVALID_MEMORY', 'memory.store must be a boolean');
        return { sessionId, parentSessionId, topK, store };
    }

    static key(username, sessionId) {
        return `${username ?? '_anonymous'}|${sessionId}`;
    }

    static vaultScope(key) {
        return `session:${crypto.createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
    }

    /** Sessions of a user (newest first), without content. */
    async sessions(username, { limit = 100 } = {}) {
        return this._repo.sessions({ username, limit });
    }

    /** Deletes one conversation of a user and its vault. */
    async deleteSession(username, sessionId, vaultRepository = null) {
        if (typeof sessionId !== 'string' || !SAFE_ID.test(sessionId)) throw new GatewayError(400, 'INVALID_MEMORY', 'invalid sessionId');
        const key = ConversationMemoryStage.key(username, sessionId);
        await this._repo.deleteSession(key);
        if (vaultRepository) await Promise.resolve(vaultRepository.delete(ConversationMemoryStage.vaultScope(key))).catch(() => {});
        return { sessionId, deleted: true };
    }

    /** Right to erasure: every stored message of the user and the Secure Data vaults of their sessions. */
    async eraseUser(username, vaultRepository = null) {
        let vaults = 0;
        if (vaultRepository) {
            for (const s of await this._repo.sessions({ username, limit: 100000 })) {
                await Promise.resolve(vaultRepository.delete(ConversationMemoryStage.vaultScope(ConversationMemoryStage.key(username, s.sessionId)))).catch(() => {});
                vaults++;
            }
        }
        const messages = await this._repo.deleteByUser(username);
        return { messages, vaults };
    }

    async before(ctx) {
        const raw = ctx.request?.memory;
        if (raw === undefined) return;
        const { memory, ...request } = ctx.request;
        ctx.request = request;
        const mem = this.parse(raw);
        if (!mem) return;

        const key = ConversationMemoryStage.key(ctx.username, mem.sessionId);
        ctx.sessionId = mem.sessionId;
        ctx.parentSessionId = mem.parentSessionId;
        ctx.vaultScope = ConversationMemoryStage.vaultScope(key);

        const messages = Array.isArray(request.messages) ? request.messages : [];
        let lead = 0;
        while (lead < messages.length && messages[lead]?.role === 'system') lead++;
        // System messages are never stored, wherever they are: a client that sends its system prompt
        // after the new turn on every call (an agent engine's ReAct loop: [...delta, system]) would
        // otherwise get it back from the history N times.
        const fresh = messages.slice(lead).filter(m => m?.role !== 'system');
        ctx.memory = { key, sessionId: mem.sessionId, parentSessionId: mem.parentSessionId, fresh, saved: !mem.store };

        if (!mem.topK) return;
        let history = [];
        try {
            const entries = await this._repo.last(key, mem.topK);
            history = (await Promise.all(entries.map(e => this._open(e)))).filter(m => m?.role !== 'system'); // stored before system messages were excluded
        } catch (err) {
            this._metric('memory.store_errors', { action: 'load' });
            if (this._failMode === 'closed') throw new GatewayError(503, 'MEMORY_UNAVAILABLE', 'conversation memory is temporarily unavailable', { cause: err });
            log.error(`conversation memory load failed (failMode open: call goes on without history): ${err.message}`);
            ctx.memory.loadFailed = true;
        }
        const joined = ConversationWindow.join(history, fresh);
        const past = joined.slice(0, joined.length - fresh.length);
        ctx.memory.historyMessages = past.length;
        // The caller's messages go exactly as sent (a system prompt in the middle or at the end stays there).
        if (past.length) ctx.request = { ...request, messages: [...messages.slice(0, lead), ...past, ...messages.slice(lead)] };
    }

    async after(ctx) {
        const mem = ctx.memory;
        if (!mem || mem.saved || !ctx.response) return;
        mem.saved = true;
        const turn = [...mem.fresh, ConversationWindow.assistantMessage(ctx.response)];
        const at = this._now();
        try {
            const entries = await Promise.all(turn.map(async (message, i) => ({
                key: mem.key,
                sessionId: mem.sessionId,
                parentSessionId: mem.parentSessionId,
                username: ctx.username ?? null,
                seq: at * 1000 + ((this._seq++ + i) % 1000),
                createdAt: new Date(at).toISOString(),
                role: message.role,
                message: await this._seal(message),
            })));
            await this._repo.append(entries);
        } catch (err) {
            this._metric('memory.store_errors', { action: 'save' });
            log.error(`conversation memory save failed for a turn (session history misses it): ${err.message}`);
        }
    }

    async _seal(message) {
        const json = JSON.stringify(message);
        return this._cipher ? { enc: await this._cipher.encrypt(json) } : { json };
    }

    async _open(entry) {
        const m = entry.message ?? {};
        if (m.enc !== undefined) {
            if (!this._cipher) throw new Error('a stored message is encrypted but no cipher is configured');
            return JSON.parse(await this._cipher.decrypt(m.enc));
        }
        return JSON.parse(m.json);
    }

    _metric(name, attrs) {
        try { this._telemetry?.recordMetric(name, 1, attrs); } catch { /* never breaks */ }
    }
};
