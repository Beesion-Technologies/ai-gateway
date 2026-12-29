// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { EventEmitter }  = require('events');
const IMessageProvider  = require('../../../application/ports/messaging/IMessageProvider.js');

/**
 * MemoryMessageProvider — in-process EventEmitter implementation.
 * No persistence, no cross-pod delivery. Suitable for dev, tests, and single-pod setups.
 */
class MemoryMessageProvider extends IMessageProvider {

    constructor() {
        super();
        this._emitter  = new EventEmitter();
        this._handlers = new Map(); // channel → wrapped listener
        this._emitter.setMaxListeners(0);
    }

    async connect()    {}
    async disconnect() { this._emitter.removeAllListeners(); this._handlers.clear(); }

    async publish(channel, message) {
        setImmediate(() => this._emitter.emit(channel, message));
    }

    async subscribe(channel, handler) {
        await this.unsubscribe(channel);
        const listener = (msg) => {
            Promise.resolve().then(() => handler(msg)).catch(() => {});
        };
        this._handlers.set(channel, listener);
        this._emitter.on(channel, listener);
    }

    async unsubscribe(channel) {
        const listener = this._handlers.get(channel);
        if (listener) {
            this._emitter.off(channel, listener);
            this._handlers.delete(channel);
        }
    }
}

module.exports = MemoryMessageProvider;
