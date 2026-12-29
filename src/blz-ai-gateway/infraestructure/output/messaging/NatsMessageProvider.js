// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IMessageProvider = require('../../../application/ports/messaging/IMessageProvider.js');

/**
 * NatsMessageProvider — NATS JetStream implementation.
 *
 * Guarantees: at-least-once delivery with durable consumers and explicit ACK.
 * Messages are retained in the stream; consumers resume from their last position.
 *
 * Requires: npm install nats
 *
 * Config shape:
 *   {
 *     servers:     string | string[],  // e.g. 'nats://localhost:4222'
 *     streamName:  string,             // JetStream stream name (default: 'blz-ai-events')
 *     streamSubjectPrefix: string,     // subject prefix (default: 'blz.events')
 *     durableName: string,             // durable consumer prefix (default: 'gw-consumers')
 *     credentials: string,             // optional NATS credentials file path
 *   }
 *
 * Subject convention: <streamSubjectPrefix>.<channel>
 */
class NatsMessageProvider extends IMessageProvider {

    constructor({
        servers            = 'nats://localhost:4222',
        streamName         = 'blz-ai-events',
        streamSubjectPrefix = 'blz.events',
        durableName        = 'gw-consumers',
        credentials,
    } = {}) {
        super();
        this._servers             = servers;
        this._streamName          = streamName;
        this._streamSubjectPrefix = streamSubjectPrefix;
        this._durableName         = durableName;
        this._credentials         = credentials;
        this._nc                  = null;
        this._js                  = null;
        this._sc                  = null;
        this._subscriptions       = new Map(); // channel → JetStream subscription
    }

    async connect() {
        const nats              = require('nats');
        const connectOptions    = { servers: this._servers };
        if (this._credentials) connectOptions.credentials = this._credentials;

        this._nc = await nats.connect(connectOptions);
        this._js = this._nc.jetstream();
        this._sc = nats.StringCodec();

        await this._ensureStream();
    }

    async disconnect() {
        for (const sub of this._subscriptions.values()) {
            sub.unsubscribe();
        }
        this._subscriptions.clear();
        await this._nc?.drain();
        this._nc = null;
        this._js = null;
    }

    async publish(channel, message) {
        const subject = this._subject(channel);
        await this._js.publish(subject, this._sc.encode(JSON.stringify(message)));
    }

    async subscribe(channel, handler) {
        await this.unsubscribe(channel);

        const nats    = require('nats');
        const subject = this._subject(channel);

        const sub = await this._js.subscribe(subject, {
            config: {
                durable_name:    `${this._durableName}.${channel}`,
                ack_policy:      nats.AckPolicy.Explicit,
                deliver_policy:  nats.DeliverPolicy.New,
                filter_subject:  subject,
            },
        });
        this._subscriptions.set(channel, sub);

        // Fire-and-forget consumer loop
        (async () => {
            for await (const msg of sub) {
                let data;
                try {
                    data = JSON.parse(this._sc.decode(msg.data));
                } catch {
                    msg.nak();
                    continue;
                }
                try {
                    await handler(data);
                    msg.ack();
                } catch {
                    // Negative ack — NATS will redeliver according to consumer config
                    msg.nak();
                }
            }
        })();
    }

    async unsubscribe(channel) {
        const sub = this._subscriptions.get(channel);
        if (sub) {
            sub.unsubscribe();
            this._subscriptions.delete(channel);
        }
    }

    // ── Private ───────────────────────────────────────────────────────────────

    async _ensureStream() {
        const jsm = await this._nc.jetstreamManager();
        try {
            await jsm.streams.info(this._streamName);
        } catch {
            await jsm.streams.add({
                name:     this._streamName,
                subjects: [`${this._streamSubjectPrefix}.>`],
            });
        }
    }

    _subject(channel) { return `${this._streamSubjectPrefix}.${channel}`; }
}

module.exports = NatsMessageProvider;
