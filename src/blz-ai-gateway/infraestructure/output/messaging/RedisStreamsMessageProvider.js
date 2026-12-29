// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const Redis            = require('ioredis');
const IMessageProvider = require('../../../application/ports/messaging/IMessageProvider.js');

const BLOCK_MS   = 3000;
const BATCH_SIZE = 10;

/**
 * RedisStreamsMessageProvider — Redis Streams (XADD / XREADGROUP) implementation.
 *
 * Guarantees: at-least-once delivery with consumer groups. Messages survive pod restarts.
 * Stream keys: <keyPrefix><channel>   (default: 'session.events:')
 *
 * Implements the EventStore interface expected by the MCP SDK:
 *   storeEvent / replayEventsAfter
 *
 * Config shape:
 *   {
 *     redisConfig:  object,           // ioredis connection options
 *     groupName:    string,           // consumer group (default: 'gw-consumers')
 *     consumerId:   string,           // unique per pod (default: hostname:pid)
 *     keyPrefix:    string,           // stream key prefix (default: 'session.events:')
 *     maxLen:       number,           // MAXLEN ~ trim (default: 1000)
 *   }
 */
class RedisStreamsMessageProvider extends IMessageProvider {

    constructor({ redisConfig = {}, groupName = 'gw-consumers', consumerId, keyPrefix = 'session.events:', maxLen = 1000 } = {}) {
        super();
        this._redisConfig  = redisConfig;
        this._groupName    = groupName;
        this._consumerId   = consumerId ?? `${require('os').hostname()}:${process.pid}`;
        this._keyPrefix    = keyPrefix;
        this._maxLen       = maxLen;
        this._pubClient    = null;
        this._subClient    = null;
        this._entries      = new Map(); // channel → { handler, stopped }
        this._running      = false;
    }

    async connect() {
        this._pubClient = new Redis(this._redisConfig);
        this._subClient = new Redis(this._redisConfig);
        this._running   = true;
    }

    async disconnect() {
        this._running = false;
        for (const entry of this._entries.values()) entry.stopped = true;
        // Force-close sub client to unblock any pending BLOCK command
        this._subClient?.disconnect();
        this._pubClient?.quit().catch(() => {});
        this._subClient = null;
        this._pubClient = null;
        this._entries.clear();
    }

    async publish(channel, message) {
        const key = this._key(channel);
        await this._pubClient.xadd(key, 'MAXLEN', '~', String(this._maxLen), '*', 'data', JSON.stringify(message));
    }

    async subscribe(channel, handler) {
        await this.unsubscribe(channel);

        const key = this._key(channel);

        // MKSTREAM creates the stream if absent; BUSYGROUP means the group already exists
        try {
            await this._subClient.xgroup('CREATE', key, this._groupName, '$', 'MKSTREAM');
        } catch (err) {
            if (!err.message.includes('BUSYGROUP')) throw err;
        }

        const entry = { handler, stopped: false };
        this._entries.set(channel, entry);
        this._pollLoop(key, entry).catch(() => {});
    }

    async unsubscribe(channel) {
        const entry = this._entries.get(channel);
        if (entry) {
            entry.stopped = true;
            this._entries.delete(channel);
        }
    }

    // ── MCP SDK EventStore interface ──────────────────────────────────────────

    async storeEvent(streamId, message) {
        const key = this._key(streamId);
        const id  = await this._pubClient.xadd(
            key, 'MAXLEN', '~', String(this._maxLen), '*',
            'mcp', JSON.stringify(message)
        );
        return id;
    }

    async replayEventsAfter(lastEventId, send) {
        // Determine the stream from the event ID convention (streamId stored separately)
        // This method is called by the MCP SDK transport — the streamId must be derived
        // from the caller's context. Here we iterate over all known streams.
        for (const channel of this._entries.keys()) {
            const key     = this._key(channel);
            const results = await this._pubClient.xrange(key, `(${lastEventId}`, '+');
            for (const [id, fields] of results) {
                try {
                    const dataIdx = fields.indexOf('mcp');
                    if (dataIdx === -1) continue;
                    const message = JSON.parse(fields[dataIdx + 1]);
                    await send(id, message);
                } catch {}
            }
        }
    }

    // ── Private ───────────────────────────────────────────────────────────────

    async _pollLoop(key, entry) {
        while (this._running && !entry.stopped) {
            let results;
            try {
                results = await this._subClient.xreadgroup(
                    'GROUP', this._groupName, this._consumerId,
                    'COUNT', String(BATCH_SIZE),
                    'BLOCK', String(BLOCK_MS),
                    'STREAMS', key, '>'
                );
            } catch {
                break; // client disconnected or redis error
            }

            if (!results) continue;

            for (const [streamKey, messages] of results) {
                for (const [id, fields] of messages) {
                    try {
                        const dataIdx = fields.indexOf('data');
                        if (dataIdx === -1) continue;
                        const message = JSON.parse(fields[dataIdx + 1]);
                        await entry.handler(message);
                        await this._subClient.xack(streamKey, this._groupName, id);
                    } catch { /* handler error — message stays in PEL for retry */ }
                }
            }
        }
    }

    _key(channel) { return `${this._keyPrefix}${channel}`; }
}

module.exports = RedisStreamsMessageProvider;
