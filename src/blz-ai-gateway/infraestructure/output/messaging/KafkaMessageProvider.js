// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IMessageProvider = require('../../../application/ports/messaging/IMessageProvider.js');

/**
 * KafkaMessageProvider — Apache Kafka implementation via kafkajs.
 *
 * Guarantees: at-least-once delivery. Consumer groups enable ordered, persistent delivery.
 * Topic creation: auto-created on first subscribe if broker allows it; otherwise create manually.
 *
 * Requires: npm install kafkajs
 *
 * Config shape:
 *   {
 *     brokers:  string[],    // e.g. ['kafka:9092']
 *     clientId: string,      // (default: 'blz-ai-gateway')
 *     groupId:  string,      // consumer group prefix (default: 'gw-consumers')
 *     ssl:      object,      // optional kafkajs ssl config
 *     sasl:     object,      // optional kafkajs sasl config
 *   }
 */
class KafkaMessageProvider extends IMessageProvider {

    constructor({ brokers, clientId = 'blz-ai-gateway', groupId = 'gw-consumers', ssl, sasl } = {}) {
        super();
        if (!brokers?.length) throw new Error('[KafkaMessageProvider] brokers is required');
        this._brokerConfig = { brokers, clientId, ...(ssl  && { ssl  }), ...(sasl && { sasl }) };
        this._groupId      = groupId;
        this._kafka        = null;
        this._producer     = null;
        this._consumers    = new Map(); // channel → kafkajs consumer
    }

    async connect() {
        const { Kafka } = require('kafkajs');
        this._kafka    = new Kafka(this._brokerConfig);
        this._producer = this._kafka.producer();
        await this._producer.connect();
    }

    async disconnect() {
        for (const consumer of this._consumers.values()) {
            await consumer.disconnect().catch(() => {});
        }
        this._consumers.clear();
        await this._producer?.disconnect().catch(() => {});
        this._producer = null;
        this._kafka    = null;
    }

    async publish(channel, message) {
        await this._producer.send({
            topic:    channel,
            messages: [{ value: JSON.stringify(message) }],
        });
    }

    async subscribe(channel, handler) {
        await this.unsubscribe(channel);

        // Each channel gets its own consumer instance within the shared group
        const consumer = this._kafka.consumer({ groupId: `${this._groupId}.${channel}` });
        await consumer.connect();
        await consumer.subscribe({ topic: channel, fromBeginning: false });
        await consumer.run({
            eachMessage: async ({ message }) => {
                let data;
                try { data = JSON.parse(message.value.toString()); } catch { return; }
                await handler(data);
            },
        });
        this._consumers.set(channel, consumer);
    }

    async unsubscribe(channel) {
        const consumer = this._consumers.get(channel);
        if (consumer) {
            await consumer.disconnect().catch(() => {});
            this._consumers.delete(channel);
        }
    }
}

module.exports = KafkaMessageProvider;
