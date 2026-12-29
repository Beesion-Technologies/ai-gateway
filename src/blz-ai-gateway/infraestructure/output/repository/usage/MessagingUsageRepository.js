// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IUsageRepository = require('../../../../application/ports/persistence/IUsageRepository.js');

/**
 * MessagingUsageRepository — write-only sink: publishes each batch of usage
 * records to a topic through an IMessageProvider (Kafka, NATS, Redis Streams…),
 * for ingestion elsewhere (e.g. ClickHouse's Kafka engine, a billing system).
 *
 * The usage API can't read from it: query()/get() answer 501.
 *
 *   persistence.usecases.usage:
 *     adapter: messaging
 *     topic: gateway.usage
 */
module.exports = class MessagingUsageRepository extends IUsageRepository {

    /** @param {{ messageProvider: object, topic?: string }} opts */
    constructor({ messageProvider, topic = 'gateway.usage' } = {}) {
        super();
        if (!messageProvider) throw new Error('[MessagingUsageRepository] messageProvider is required');
        this._provider = messageProvider;
        this._topic = topic;
        this._connected = null;
    }

    /** Records already published can't be changed: the consumer side has to apply erasures. */
    async anonymizeUser() { return null; }

    async append(records) {
        if (!records.length) return;
        this._connected ??= this._provider.connect().catch((err) => { this._connected = null; throw err; });
        await this._connected;
        await this._provider.publish(this._topic, { type: 'gateway.usage', records });
    }

    get readable() { return false; }

    async query() { throw notReadable(); }

    async get() { throw notReadable(); }

    async summarize() { throw notReadable(); }
};

function notReadable() {
    return Object.assign(new Error('usage records are published to a message topic and cannot be queried from the gateway (persistence.usecases.usage.adapter: messaging)'), { httpStatus: 501, code: 'USAGE_NOT_QUERYABLE' });
}
