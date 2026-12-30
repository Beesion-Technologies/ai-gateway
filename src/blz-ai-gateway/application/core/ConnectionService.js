// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../helper/Log.js').get('ConnectionService');
const ShortCache = require('../helper/ShortCache.js');

/** Clients of a caller session nobody used in this time are closed (nothing says when a session ended). */
const SESSION_IDLE_MS = 15 * 60 * 1000;
const MAX_SESSION_CLIENTS = 1000;

module.exports = class ConnectionService {

    /**
     * @param {object} connectionRepository - Repository for persisting connection configs.
     * @param {object} helpers              - Utility helpers. Must expose resolveEnvDeep(obj).
     * @param {object} [opts]
     * @param {number} [opts.cacheMs=0]     - How long a connection is kept in memory (a change made here applies at once).
     */
    constructor(connectionRepository, helpers, { cacheMs = 0, sessionIdleMs = SESSION_IDLE_MS, maxSessionClients = MAX_SESSION_CLIENTS } = {}) {
        this._connectionRepository = connectionRepository;
        this._known = new ShortCache({ ttlMs: cacheMs }); // connections read for each call
        this._connecting = new Map(); // client → its connect() in flight
        this._used = new Map();       // key of a session client → last use, oldest first
        this._sessionIdleMs = sessionIdleMs;
        this._maxSessionClients = maxSessionClients;
        this._helpers              = helpers;
        this._transports = new Map();   // transportName → factory fn
        this._clientCache = new Map();   // connectionName → client instance
    }

    /**
     * Enables persistent storage for connections via MongoDB.
     *
     * @param {object} opts
     * @param {object} opts.mongoDbConnection - Active MongoDB connection instance.
     */
    setPersistConnections({ mongoDbConnection }) {
        this._connectionRepository.Connection = mongoDbConnection;
    }

    // ─── Transport registry ──────────────────────────────────────────────────────

    /**
     * Registers a named transport factory.
     * The factory receives only the connection config — never runtime metadata.
     *
     * @param {string}   name    - Transport identifier. e.g. 'http', 'websocket', 'stdio'
     * @param {Function} factory - (config) => clientInstance
     * @returns {this}
     */
    addTransport(name, factory) {
        if (!name || typeof factory !== 'function') {
            throw new Error(`[ConnectionService] Transport "${name}" requires a factory function`);
        }
        this._transports.set(name.toLowerCase(), factory);
        return this;
    }

    /**
     * Removes a registered transport by name.
     *
     * @param {string} name - Transport identifier to remove.
     * @returns {this}
     */
    removeTransport(name) {
        this._transports.delete(name.toLowerCase());
        return this;
    }

    /**
     * Returns the names of all registered transports.
     *
     * @returns {string[]}
     */
    listTransportNames() {
        return [...this._transports.keys()];
    }

    // ─── Connection management ─────────────────────────────────────────────────

    /**
     * Persists a connection config and invalidates the client cache for that connection.
     * The full config object is forwarded to the transport factory when the client is first created.
     *
     * @param {object} connection          - Any fields besides name/transport are forwarded to the transport factory.
     * @param {string} connection.name      - Unique connection identifier. e.g. 'billing-mcp'
     * @param {string} connection.transport - Registered transport name. e.g. 'stdio'
     * @returns {Promise<this>}
     */
    async addConnection(connection) {
        const { name, transport } = connection;

        if (!name) throw new Error('[ConnectionService] Connection "name" is required');
        if (!transport) throw new Error(`[ConnectionService] Connection "${name}" requires a "transport" field`);

        const factory = this._transports.get(transport.toLowerCase());
        if (!factory) {
            const available = this.listTransportNames().join(', ') || '(none)';
            throw new Error(`[ConnectionService] Unknown transport "${transport}". Registered: ${available}`);
        }

        await this._connectionRepository.save(connection);
        this._dropClients(name);
        log.info(`Connection registered: ${name} (${transport})`);
        return this;
    }

    /**
     * Persists multiple connections sequentially.
     * Individual failures are logged but do not stop the remaining registrations.
     *
     * @param {object[]} connections - Array of connection config objects.
     * @returns {Promise<this>}
     */
    async addConnections(connections = []) {
        for (const connection of connections) {
            try {
                await this.addConnection(connection);
            } catch (err) {
                log.error(`Failed to register "${connection.name}": ${err.message}`, { err, connection: connection.name });
            }
        }
        return this;
    }

    /**
     * Removes a connection from the repository and invalidates its client cache entry.
     *
     * @param {string} name - Connection name to remove.
     * @returns {Promise<this>}
     */
    async removeConnection(name) {
        await this._connectionRepository.remove(name);
        this._dropClients(name);
        log.info(`Removed connection: ${name}`);
        return this;
    }

    // ─── Connection introspection ──────────────────────────────────────────────

    /**
     * Returns the names of all persisted connections.
     *
     * @returns {Promise<string[]>}
     */
    async listConnectionNames() {
        const connections = await this._connectionRepository.search({ view: 'simple' });
        return connections.items.map(c => c.name);
    }

    /**
     * Returns true if a connection with the given name exists.
     *
     * @param {string} name - Connection name.
     * @returns {Promise<boolean>}
     */
    async hasConnection(name) {
        return this._connectionRepository.exists(name);
    }

    /**
     * Returns a connection config by name.
     *
     * @param {string} name - Connection name.
     * @returns {Promise<object|null>}
     */
    async getConnection(name) {
        return this._known.get(name, () => this._connectionRepository.get(name));
    }

    /**
     * Updates an existing connection config and invalidates its client cache entry.
     * Only provided fields are overwritten — other fields are preserved.
     *
     * @param {object} connection
     * @param {string} connection.name - Must match an existing connection.
     * @returns {Promise<this>}
     */
    async updateConnection(connection) {
        const { name } = connection;
        if (!name) throw new Error('[ConnectionService] Connection "name" is required');

        const existing = await this._connectionRepository.get(name);
        if (!existing) throw new Error(`[ConnectionService] Connection "${name}" not found`);

        const updated = { ...existing, ...connection };
        await this._connectionRepository.save(updated);
        this._dropClients(name);
        log.info(`Connection updated: ${name}`);
        return this;
    }

    /**
     * Returns a cached client for the connection, creating and connecting it on first use.
     *
     * Stateless clients (e.g. websocket-reverse) declare isStateless = true and are NOT
     * cached — a fresh instance is created on every call. All session/context resolution
     * is the client's own responsibility at call time.
     *
     * Stateful clients (stdio, http, websocket) are cached after the first creation
     * and reused on subsequent calls, reconnecting if needed.
     *
     * @param {string} connectionName        - Connection name.
     * @param {object} [metadata={}]         - Caller identity.
     * @param {object} [metadata.origin]     - Identity of whoever originated the call chain —
     *                                          used here to scope the client cache per user session
     *                                          for session-scoped transports (e.g. websocket-reverse).
     * @param {string} [metadata.origin.sessionId]
     * @returns {Promise<object>} Connected client instance.
     * @throws {Error} If the connection is not found or its transport is not registered.
     */
    async getClient(connectionName, metadata = {}) {
        const connection = await this.getConnection(connectionName);
        if (!connection) {
            const available = (await this.listConnectionNames()).join(', ') || '(none)';
            throw new Error(`[ConnectionService] No connection for agent "${connectionName}". Registered: ${available}`);
        }

        const factory = this._transports.get(connection.transport);
        if (!factory) {
            throw new Error(`[ConnectionService] Transport "${connection.transport}" not registered for agent "${connectionName}"`);
        }

        const _connection = this._helpers.resolveEnvDeep(connection);
        // A `timeout: $VAR` (see McpConnectionsConfigParser) only becomes a
        // value here, as a string — clients expect a number of ms.
        if (typeof _connection?.timeout === 'string' && /^\s*\d+\s*$/.test(_connection.timeout)) {
            _connection.timeout = Number(_connection.timeout);
        }

        // Session-scoped transports get a separate cache entry per origin sessionId
        const originSessionId = metadata?.origin?.sessionId;
        const cacheKey = originSessionId
            ? `${connectionName}:${originSessionId}`
            : connectionName;

        let pending = this._clientCache.get(cacheKey);
        const mine = !pending;
        if (mine) {
            pending = this._createClient(factory, _connection, connectionName, metadata);
            this._clientCache.set(cacheKey, pending);
            const forget = () => { if (this._clientCache.get(cacheKey) === pending) { this._clientCache.delete(cacheKey); this._used.delete(cacheKey); } };
            pending.then(client => { if (client?.isStateless) forget(); }, forget);
        }
        if (originSessionId) this._usedNow(cacheKey);
        const client = await pending;
        // A stateless client belongs to the call it was created for.
        if (client?.isStateless) return mine ? client : factory(_connection, metadata);

        if (!client.isConnected) await this._connect(client);
        return client;
    }

    /** @private A new client, connected unless it is stateless. */
    async _createClient(factory, connection, name, metadata) {
        let client;
        try {
            client = await factory(connection, metadata);
        } catch (err) {
            log.error(`Error creating client for "${name}": ${err.message}`, { err, connection: name });
            throw err;
        }
        if (client?.isStateless) return client;
        try {
            await this._connect(client);
        } catch (err) {
            log.error(`Error connecting client for "${name}": ${err.message}`, { err, connection: name, transport: connection?.transport });
            Promise.resolve().then(() => client.close?.()).catch(() => { });
            throw err;
        }
        return client;
    }

    /**
     * Forgets and closes every cached client of a connection: the shared one and those of each
     * caller session (`name:sessionId`), which would keep calling with the previous url or key.
     * @private
     */
    _dropClients(name) {
        this._known.clear();
        for (const key of [...this._clientCache.keys()]) {
            if (key === name || key.startsWith(`${name}:`)) this._dropClient(key);
        }
    }

    /** @private `_clientCache` keeps promises: concurrent first calls share one client. */
    _dropClient(key) {
        const pending = this._clientCache.get(key);
        this._clientCache.delete(key);
        this._used.delete(key);
        Promise.resolve(pending).then(client => client?.close?.())
            .catch(err => log.warn(`Error closing client "${key}": ${err.message}`));
    }

    /** @private One client, connected once, however many callers ask for it at the same time. */
    async _connect(client) {
        if (!this._connecting.has(client)) {
            this._connecting.set(client, Promise.resolve().then(() => client.connect()).finally(() => this._connecting.delete(client)));
        }
        return this._connecting.get(client);
    }

    /** @private Notes the use of a session's client and closes those nobody uses, or the oldest over the limit. */
    _usedNow(key) {
        const now = Date.now();
        this._used.delete(key);
        this._used.set(key, now);
        for (const [k, at] of this._used) {
            if (now - at < this._sessionIdleMs && this._used.size <= this._maxSessionClients) break;
            this._dropClient(k);
        }
    }

    /**
     * Calls fn(client, name) for every registered connection in parallel.
     * Results are collected via Promise.allSettled — failures for individual
     * connections are captured as { error } entries and do not block others.
     *
     * @param {Function} fn - (client, connectionName) => any
     * @returns {Promise<Record<string, any>>} Map of connectionName → result or { error }
     */
    async forAll(fn) {
        const names = await this.listConnectionNames();
        const settled = await Promise.allSettled(
            names.map(async name => fn(await this.getClient(name), name))
        );
        return Object.fromEntries(
            settled.map((r, i) => [
                names[i],
                r.status === 'fulfilled' ? r.value : { error: r.reason?.message ?? 'Unknown error' }
            ])
        );
    }

    async searchConnections({ name, description, tags, enabled, limit = 20, offset = 0, view } = {}) {
        const result = await this._connectionRepository.search({ name, description, tags, enabled, limit, offset, view });
        return result;
    }
};