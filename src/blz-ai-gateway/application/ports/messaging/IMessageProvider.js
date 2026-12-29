// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * IMessageProvider — port for cross-pod message delivery.
 *
 * Abstracts the underlying transport (Redis Pub/Sub, Redis Streams, Kafka, NATS).
 * All messages are plain JS objects. Serialization is the adapter's responsibility.
 *
 * Lifecycle: connect() → publish/subscribe → disconnect()
 *
 * Channel naming convention (recommended, not enforced here):
 *   session.events:<sessionId>   — events for a user session
 *   pod.events:<podId>           — messages addressed to a specific pod
 */
class IMessageProvider {

    /**
     * Establishes connections to the underlying broker.
     * Must be called before publish/subscribe.
     *
     * @returns {Promise<void>}
     */
    async connect() { throw new Error('not implemented'); }

    /**
     * Closes all broker connections and stops background consumers.
     *
     * @returns {Promise<void>}
     */
    async disconnect() { throw new Error('not implemented'); }

    /**
     * Publishes a message to the given channel.
     *
     * @param {string} channel
     * @param {object} message  - plain JS object; will be JSON-serialized
     * @returns {Promise<void>}
     */
    async publish(channel, message) { throw new Error('not implemented'); }

    /**
     * Subscribes to messages on a channel.
     * The handler is called for each message received.
     * Calling subscribe on the same channel twice replaces the previous handler.
     *
     * @param {string}   channel
     * @param {Function} handler  - async (message: object) => void
     * @returns {Promise<void>}
     */
    async subscribe(channel, handler) { throw new Error('not implemented'); }

    /**
     * Stops consuming messages from a channel.
     *
     * @param {string} channel
     * @returns {Promise<void>}
     */
    async unsubscribe(channel) { throw new Error('not implemented'); }
}

module.exports = IMessageProvider;
