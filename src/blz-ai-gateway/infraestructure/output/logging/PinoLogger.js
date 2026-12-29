// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const os = require('os');
const ILogger = require('../../../application/ports/logging/ILogger.js');
const RequestContext = require('../../../application/helper/RequestContext.js');
const LogOutput = require('../../../application/helper/LogOutput.js');
const { LEVELS, normalizeLevel, normalizeLevels } = require('./LogLevels.js');

/**
 * Field paths censored on every line — a safety net, not the primary control:
 * callers must not pass secrets in the first place (see ILogger's contract).
 */
const REDACT_PATHS = [
    'apiKey', '*.apiKey', 'apikey', '*.apikey', 'api_key', '*.api_key',
    'authorization', '*.authorization', 'headers.authorization', 'headers["x-api-key"]',
    'password', '*.password', 'secret', '*.secret', 'token', '*.token',
    'accessToken', '*.accessToken', 'refreshToken', '*.refreshToken', 'bearer', '*.bearer',
];

const ZERO_TRACE_ID = '00000000000000000000000000000000';

/**
 * Lazily-resolved OTel API (optional dependency): trace/span ids of the active
 * span, so Grafana can jump from a log line in Loki to its trace in Tempo.
 */
let otelApi;
function activeSpanFields() {
    if (otelApi === undefined) {
        try { otelApi = require('@opentelemetry/api'); } catch { otelApi = null; }
    }
    const ctx = otelApi?.trace.getActiveSpan()?.spanContext();
    if (!ctx || !ctx.traceId || ctx.traceId === ZERO_TRACE_ID) return {};
    return { trace_id: ctx.traceId, span_id: ctx.spanId };
}

/**
 * PinoLogger — structured JSON logging (`logging.adapter: pino`).
 *
 * One JSON object per line on stdout (or `destination`), meant to be collected
 * by Grafana Alloy into Loki.
 * Every line carries: level (as a string), time (ISO), service, module, msg,
 * and — when there is one — the request's correlation_id (RequestContext) and
 * the active span's trace_id/span_id.
 */
module.exports = class PinoLogger extends ILogger {

    /**
     * @param {object} [opts]
     * @param {string} [opts.level='info']
     * @param {object} [opts.levels]       - Per-module override, e.g. { LlmProvider: 'debug' }.
     * @param {string} [opts.service]      - `service` field; defaults to OTEL_SERVICE_NAME.
     * @param {boolean} [opts.pretty=false] - Human-readable output (needs `pino-pretty`; dev only).
     * @param {'stdout'|'stderr'} [opts.output='stdout'] - Default destination; stderr anyway once a
     *   stdio protocol transport reserves stdout (LogOutput).
     * @param {object} [opts.destination] - Writable stream (tests). Overrides `output`.
     */
    constructor({ level = 'info', levels = {}, service, pretty = false, output = 'stdout', destination } = {}) {
        super();
        const pino = require('pino');
        this._level = normalizeLevel(level);
        this._levels = normalizeLevels(levels);
        this._children = new Map();

        const options = {
            level: 'trace', // children decide; the root never filters on its own
            messageKey: 'msg',
            timestamp: pino.stdTimeFunctions.isoTime,
            base: { service: service ?? process.env.OTEL_SERVICE_NAME ?? 'blz-ai', pid: process.pid, hostname: os.hostname() },
            formatters: { level: (label) => ({ level: label }) },
            redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
            mixin: () => ({ ...RequestContext.logFields(), ...activeSpanFields() }),
        };
        if (pretty && !destination) {
            options.transport = { target: 'pino-pretty', options: { destination: output === 'stderr' ? 2 : 1 } };
            this._root = pino(options);
        } else {
            // Resolved on every write, so a stdio transport reserving stdout after
            // the logger was built still diverts the lines to stderr.
            this._root = pino(options, destination ?? { write: (line) => LogOutput.stream(output).write(line) });
        }
    }

    isLevelEnabled(level, module) {
        const threshold = (module && this._levels[module]) || this._level;
        return LEVELS[level] >= LEVELS[threshold];
    }

    log(level, module, msg, fields) {
        if (!this.isLevelEnabled(level, module)) return;
        const logger = this._child(module);
        if (fields && Object.keys(fields).length) logger[level](fields, msg);
        else logger[level](msg);
    }

    async flush() {
        await new Promise((resolve) => {
            try { this._root.flush(() => resolve()); } catch { resolve(); }
        });
    }

    _child(module) {
        const key = module ?? '';
        let child = this._children.get(key);
        if (!child) {
            child = module ? this._root.child({ module }) : this._root;
            this._children.set(key, child);
        }
        return child;
    }
};
