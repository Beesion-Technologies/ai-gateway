// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const NoopSpan = require('./NoopSpan.js');

/**
 * application/ports/telemetry/index.js
 *
 * Telemetry port — owned by the application core.
 * Implementation lives in infraestructure/output/telemetry/TelemetryAdapters.js.
 *
 * Contract: NEVER throw into the gateway. Swallow all errors internally.
 *
 * Standard metric names: see infraestructure/output/telemetry/MetricCatalog.js
 * (name → OTel instrument, kind, unit, allowed attributes). Attributes outside
 * MetricCatalog.ALLOWED_ATTRIBUTES are dropped by the OTel adapter — never pass
 * usernames, API keys, task ids or any other high-cardinality value as a label.
 */
module.exports = class ITelemetryAdapter {
    /**
     * @param {string} name
     * @param {object} [attributes]
     * @param {ISpan|string} [parent] - Either a span wrapper previously returned by
     *                                startSpan() (nests under it directly), or a W3C
     *                                `traceparent` string received from another process
     *                                (A2A delegation carries this
     *                                in the task's metadata so the sub-task's root span
     *                                joins the parent's trace instead of starting a new
     *                                one). If omitted, falls back to whatever context
     *                                happens to be active. Needed because Orchestrator
     *                                calls happen across independent async invocations
     *                                (no ambient parent/child call stack to rely on).
     * @returns {ISpan}
     */
    startSpan(name, attributes = {}, parent = null) { return new NoopSpan(); }
    /**
     * Serializes a span's context as a W3C `traceparent` string, so it can be
     * forwarded across a process boundary (e.g. in A2A delegation task metadata)
     * and used as `parent` in a later startSpan() call on the receiving side.
     * @param {ISpan} span
     * @returns {string|null}
     */
    getTraceParent(span) { return null; }
    recordMetric(name, value, attrs = {}) {}
    /**
     * Registers an observable gauge, read at every metric export.
     * @param {string} name - e.g. 'circuit.state'
     * @param {Function} callback - () => [{ value: number, attrs: object }]
     */
    observeGauge(name, callback) {}
    async flush() {}
}