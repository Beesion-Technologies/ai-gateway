// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const Redis            = require('ioredis');
const IMessageProvider = require('../../../application/ports/messaging/IMessageProvider.js');

/**
 * RedisPubSubMessageProvider — Redis PUBLISH / SUBSCRIBE implementation.
 *
 * Guarantees: at-most-once delivery. If the subscriber pod is down when a message
 * is published, the message is lost. Use RedisStreamsMessageProvider for at-least-once.
 *
 * Requires two dedicated Redis connections (pub + sub) — the subscribed connection
 * cannot be used for regular commands while in subscribe mode.
 *
 * Config shape:
 *   { host, port, password, db, tls }  — standard ioredis options
 */
class RedisPubSubMessageProvider extends IMessageProvider {

    constructor(redisConfig = {}) {
        super();
        this._config   = redisConfig;
        this._pub      = null;
        this._sub      = null;
        this._handlers = new Map(); // channel → handler
    }

    async connect() {
        this._pub = new Redis(this._config);
        this._sub = new Redis(this._config);

        this._sub.on('message', (channel, raw) => {
            const handler = this._handlers.get(channel);
            if (!handler) return;
            let message;
            try { message = JSON.parse(raw); } catch { return; }
            Promise.resolve().then(() => handler(message)).catch(() => {});
        });
    }

    async disconnect() {
        await this._sub?.quit();
        await this._pub?.quit();
        this._sub = null;
        this._pub = null;
        this._handlers.clear();
    }

    async publish(channel, message) {
        await this._pub.publish(channel, JSON.stringify(message));
    }

    async subscribe(channel, handler) {
        await this.unsubscribe(channel);
        this._handlers.set(channel, handler);
        await this._sub.subscribe(channel);
    }

    async unsubscribe(channel) {
        if (!this._handlers.has(channel)) return;
        this._handlers.delete(channel);
        await this._sub?.unsubscribe(channel);
    }
}

module.exports = RedisPubSubMessageProvider;
