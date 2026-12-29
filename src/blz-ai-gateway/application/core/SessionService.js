// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../helper/Log.js').get('SessionService');

/**
 * SessionService — manages active GatewayClient sessions.
 *
 * Single shared instance passed to any component that needs session access:
 *   - ConnectionService (resolves sessionId for websocket-reverse transport)
 *   - AiGateway         (exposes session management to callers)
 *
 * All WebSocket lifecycle details (ws.close, readyState) are encapsulated
 * in ActiveSessionRepository — this service never touches transport internals.
 *
 * Method sections:
 *   1. Read   — getSession, firstAvailableSession, listSessions, hasSession
 *   2. Write  — deleteSession, cleanOrphanSessions
 */
module.exports = class SessionService {

    /**
     * @param {object} activeSessionRepository - ActiveSessionRepository instance.
     */
    constructor(activeSessionRepository) {
        this._activeSessionRepository = activeSessionRepository;
    }

    // ─── 1. Read ──────────────────────────────────────────────────────────────

    /**
     * Returns session metadata for a given sessionId.
     * Checks local memory first (same pod), then falls back to Redis (cross-pod).
     * The ws object is never exposed — only serializable metadata is returned.
     *
     * @param {string} sessionId
     * @returns {Promise<object>}
     * @throws {Error} If the session is not found.
     */
    async getSession(sessionId, metadata = {}) {
        const local = this._activeSessionRepository.get(sessionId);
        if (local) {
            const { ws, ...meta } = local;
            return meta;
        }
        const all = await this._activeSessionRepository.listAll();
        const session = all.find(s => s.sessionId === sessionId);
        if (!session) throw new Error(`[SessionService] Session not found: ${sessionId}`);
        return session;
    }

    /**
     * Returns the first available session in memory.
     * Used by stateless clients (e.g. McpWebSocketReverseClient) when no
     * specific sessionId is provided.
     *
     * @returns {object} Full session object including ws.
     * @throws {Error} If no active session exists.
     */
    firstAvailableSession(metadata = {}) {
        const session = this._activeSessionRepository.first();
        if (!session) throw new Error('[SessionService] No active session available');
        return session;
    }

    /**
     * Returns the full session object including ws — for infrastructure use only.
     * (e.g. McpWebSocketReverseClient needs the live ws to send RPC calls)
     *
     * @param {string} sessionId
     * @returns {object|null}
     */
    getSessionWs(sessionId) {
        return this._activeSessionRepository.get(sessionId) ?? null;
    }

    /**
     * Returns the first available session including ws — for infrastructure use only.
     *
     * @returns {object|null}
     */
    firstAvailableSessionWs() {
        return this._activeSessionRepository.first() ?? null;
    }

    /**
     * Lists all active sessions across all pods with optional filters.
     *
     * @param {object} [filters={}] - { username, repository, solution, role }
     * @returns {Promise<Array>}
     */
    async listSessions(filters = {}, metadata = {}) {
        return this._activeSessionRepository.listAll(filters);
    }

    /**
     * Returns true if a session with the given ID exists locally.
     *
     * @param {string} sessionId
     * @returns {boolean}
     */
    hasSession(sessionId) {
        return this._activeSessionRepository.has(sessionId);
    }

    // ─── 2. Write ─────────────────────────────────────────────────────────────

    /**
     * Persists a new session (called by transport adapters on WS connect).
     * The full session object including ws is stored in memory;
     * serializable metadata is also written to Redis.
     *
     * @param {object} session - { sessionId, ws, name, username, ... }
     * @returns {Promise<void>}
     */
    async saveSession(session, metadata = {}) {
        await this._activeSessionRepository.save(session);
    }

    /**
     * Removes a session from memory and Redis (called by transport adapters on WS close).
     * Does NOT close the WebSocket — the adapter is responsible for that.
     *
     * @param {string} sessionId
     * @returns {Promise<void>}
     */
    async removeSession(sessionId, metadata = {}) {
        await this._activeSessionRepository.delete(sessionId);
    }


    /**
     * Closes the WebSocket (if open) and removes the session from memory and Redis.
     *
     * @param {string} sessionId
     * @returns {Promise<{ ok: boolean }>}
     */
    async deleteSession(sessionId, metadata = {}) {
        await this._activeSessionRepository.closeAndDelete(sessionId);
        return { ok: true };
    }

    /**
     * Removes orphan sessions — entries in Redis with no live WebSocket in memory.
     * Call on gateway startup to clean up sessions from a previous process.
     *
     * @returns {Promise<{ removed: string[], count: number }>}
     */
    async cleanOrphanSessions(metadata = {}) {
        const removed = await this._activeSessionRepository.cleanOrphans();
        if (removed.length) log.info(`Cleaned ${removed.length} orphan session(s)`, { removed });
        return { removed, count: removed.length };
    }
};