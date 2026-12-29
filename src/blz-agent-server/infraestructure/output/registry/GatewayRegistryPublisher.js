// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const log = require('../../../../blz-ai-gateway/application/helper/Log.js').get('GatewayRegistryPublisher');

/**
 * GatewayRegistryPublisher — publishes this agent server's Agent Cards to the
 * AiGateway, which acts as the A2A "curated registry": the A2A server publishes
 * its cards, the registry keeps them and clients discover agents there.
 *
 * The gateway accepts a publication for `connectionName` only from the agent
 * server authenticated as that same name (the `agentServers` key / Keycloak
 * user, e.g. blz-agent-server), and fetches every published card from the
 * connection itself — this sends agent names, never cards.
 */
module.exports = class GatewayRegistryPublisher {

  /**
   * @param {object} opts
   * @param {object} opts.client          - Gateway client exposing a2aPublishAgents(connectionName, update).
   * @param {string} opts.connectionName  - Name of this agent server's A2A connection in the gateway.
   * @param {number[]} [opts.startupDelaysMs] - Waits between startup attempts (the gateway may start later).
   */
  constructor({ client, connectionName, startupDelaysMs = [5000, 15000, 30000, 60000, 120000] }) {
    this._client = client;
    this._connectionName = connectionName;
    this._startupDelaysMs = startupDelaysMs;
  }

  get connectionName() { return this._connectionName; }

  /**
   * @param {{ agents?: string[], removed?: string[], replace?: boolean }} update
   * @returns {Promise<{ registered: string[], removed: string[], failed: object[] }>}
   */
  async publish(update) {
    return this._client.a2aPublishAgents(this._connectionName, update);
  }

  /**
   * Runs `publishAll` (the full catalog) in the background, retrying while the
   * gateway is unreachable or does not know the connection yet. Never throws.
   *
   * @param {() => Promise<object|null>} publishAll
   * @returns {Promise<object|null>} The last answer, or null if every attempt failed.
   */
  async publishAtStartup(publishAll) {
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await publishAll();
        if (result) {
          const failed = result.failed ?? [];
          log.info(`published to the agent registry as "${this._connectionName}": ${result.registered?.length ?? 0} registered, ${result.removed?.length ?? 0} removed, ${failed.length} failed`);
          for (const f of failed) log.warn(`agent "${f.name}" not published: ${f.error}`);
        }
        return result;
      } catch (err) {
        const wait = this._startupDelaysMs[attempt];
        // 403: this server is not allowed to publish for that connection — retrying won't change it.
        if (wait === undefined || err?.httpStatus === 403 || err?.code === 'A2A_PUBLISH_FORBIDDEN') {
          log.warn(`could not publish to the agent registry as "${this._connectionName}": ${err.message}`);
          return null;
        }
        log.info(`agent registry not reachable yet (${err.message}); retrying in ${Math.round(wait / 1000)}s`);
        await new Promise(r => setTimeout(r, wait).unref?.());
      }
    }
  }
};
