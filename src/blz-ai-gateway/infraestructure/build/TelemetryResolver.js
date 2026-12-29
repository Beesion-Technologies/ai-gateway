// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const NoopTelemetryAdapter = require('../output/telemetry/NoopTelemetryAdapter.js');
const OtelTelemetryAdapter = require('../output/telemetry/OtelTelemetryAdapter.js');

/**
 * TelemetryResolver — builds an ITelemetryAdapter from a `telemetry: { adapter, ... }`
 * config block.
 *
 * GatewayFactory has its own inline copy of this same noop/otel resolution
 * logic (`buildTelemetry()`), used by AiGateway/Orchestrator. This module
 * exists so client-side processes that also want a `tool.call` span for
 * work they do locally (see `GatewayClientBuilder.js` — the `websocket-reverse`
 * receiving end) can resolve the
 * exact same `telemetry.adapter: otel` config shape without duplicating the
 * adapter-selection logic a second time.
 *
 * Usage:
 *   telemetry:
 *     adapter: otel
 *     serviceName: mcp-restserver-local
 */
module.exports = class TelemetryResolver {

  /**
   * @param {object} [cfg={}] - the `telemetry` config block. `adapter` defaults
   *   to 'noop' — same default as GatewayFactory.buildTelemetry().
   * @returns {Promise<import('../../application/ports/telemetry/ITelemetryAdapter')>}
   */
  static async build(cfg = {}) {
    const adapter = (cfg.adapter ?? 'noop').toLowerCase();

    let instance;
    switch (adapter) {
      case 'noop':
        instance = new NoopTelemetryAdapter();
        break;

      case 'otel':
        instance = new OtelTelemetryAdapter({
          serviceName:    cfg.serviceName,
          serviceVersion: cfg.serviceVersion,
          prometheus:     cfg.prometheus ?? null,
        });
        break;

      default:
        throw new Error(`[TelemetryResolver] Unknown telemetry adapter "${adapter}". Available: noop, otel`);
    }

    if (typeof instance.init === 'function') await instance.init();
    return instance;
  }
};
