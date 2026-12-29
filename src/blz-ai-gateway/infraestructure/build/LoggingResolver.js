// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ConsoleLogger = require('../output/logging/ConsoleLogger.js');
const PinoLogger    = require('../output/logging/PinoLogger.js');
const Log           = require('../../application/helper/Log.js');

/**
 * LoggingResolver — builds an ILogger from a `logging: { adapter, ... }` config
 * block and installs it as the process-wide adapter of the `Log` facade.
 *
 * Shared by GatewayFactory, AgentServerFactory and McpRestServerFactory, same
 * role TelemetryResolver plays for `telemetry`.
 *
 *   logging:
 *     adapter: pino        # console (default) | pino
 *     level: info          # trace | debug | info | warn | error
 *     levels:              # per-module override
 *       LlmProvider: debug
 *     service: blz-ai-gateway   # optional, defaults to OTEL_SERVICE_NAME
 *     pretty: false             # pino only, needs pino-pretty (dev)
 *     output: stdout            # stdout | stderr — stderr regardless once a stdio
 *                               # protocol transport starts (LogOutput.reserveStdout)
 */
const ADAPTERS = new Map([
    ['console', (cfg) => new ConsoleLogger({ level: cfg.level, levels: cfg.levels, output: cfg.output })],
    ['pino', (cfg) => new PinoLogger({ level: cfg.level, levels: cfg.levels, service: cfg.service, pretty: cfg.pretty === true, output: cfg.output })],
]);

module.exports = class LoggingResolver {

    /**
     * @param {object} [cfg={}] - the `logging` config block.
     * @param {Map<string, Function>} [registry] - extra/overriding adapters (GatewayFactory.register('logging', …)).
     * @returns {import('../../application/ports/logging/ILogger.js')}
     */
    static build(cfg = {}, registry = null) {
        const name = String(cfg.adapter ?? 'console').toLowerCase();
        const factory = registry?.get(name) ?? ADAPTERS.get(name);
        if (!factory) {
            const available = [...new Set([...ADAPTERS.keys(), ...(registry?.keys() ?? [])])].join(', ');
            throw new Error(`[LoggingResolver] Unknown logging adapter "${name}". Available: ${available}`);
        }
        return factory(cfg);
    }

    /**
     * Builds the adapter and installs it in `Log` — only when a `logging` block
     * is present, so a component without one never overrides another
     * component's configuration in the same process.
     *
     * @param {object|undefined} cfg - the `logging` config block.
     * @param {Map<string, Function>} [registry]
     * @returns {object|null} The installed adapter, or null when not configured.
     */
    static configure(cfg, registry = null) {
        if (!cfg) return null;
        const adapter = LoggingResolver.build(cfg, registry);
        Log.configure(adapter);
        return adapter;
    }

    /** Adapter names known out of the box. */
    static get adapters() {
        return [...ADAPTERS.keys()];
    }
};
