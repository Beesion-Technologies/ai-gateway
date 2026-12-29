// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// @ts-nocheck

const ITelemetryAdapter = require('../../../application/ports/telemetry/ITelemetryAdapter.js');
const NoopSpan          = require('../../../application/ports/telemetry/NoopSpan.js');
const OtelSdkSingleton  = require('./OtelSdkSingleton.js');
const MetricCatalog     = require('./MetricCatalog.js');

/**
 * OtelTelemetryAdapter — OpenTelemetry SDK adapter.
 *
 * Works with any OTLP/HTTP-compatible backend via env vars (HTTP chosen over gRPC to avoid requiring a separate port/protocol
 * open between services):
 *   OTEL_EXPORTER_OTLP_ENDPOINT  — e.g. http://otel-collector:4318
 *   OTEL_EXPORTER_OTLP_HEADERS   — auth headers (e.g. DD-API-KEY)
 *
 * Dependencies (already installed at the repo root — see package.json):
 *   @opentelemetry/sdk-node @opentelemetry/api
 *   @opentelemetry/exporter-trace-otlp-http
 *   @opentelemetry/exporter-metrics-otlp-http
 *   @opentelemetry/sdk-metrics @opentelemetry/resources
 *   @opentelemetry/semantic-conventions
 *
 * GatewayFactory calls init() automatically after construction.
 *
 * @param {object} [opts]
 * @param {string} [opts.serviceName='ai-gateway']
 * @param {string} [opts.serviceVersion='0.0.0']
 * @param {object} [opts.sdk] - Pre-built NodeSDK (skips internal setup, useful for testing).
 */
class OtelTelemetryAdapter extends ITelemetryAdapter {

    constructor({ serviceName = 'ai-gateway', serviceVersion = '0.0.0', sdk = null, prometheus = null } = {}) {
        super();
        this._prometheus     = prometheus; // telemetry.prometheus: { enabled, port, host }
        this._serviceName    = serviceName;
        this._serviceVersion = serviceVersion;
        this._externalSdk    = sdk;
        this._sdk            = null;
        this._tracer         = null;
        this._counters       = {};
        this._histograms     = {};
    }

    /**
     * Initialises the OTel SDK and metric instruments.
     * Called automatically by GatewayFactory.buildTelemetry().
     * @returns {Promise<this>}
     */
    async init() {
        // OtelSdkSingleton is idempotent per-process — if an entrypoint already
        // called startFromEnv() before any other require() (see
        // blz-agent-server/server.js, blz-mcp-restserver/server.js), this
        // reuses that same NodeSDK instead of starting a second one.
        const sdk = this._externalSdk ?? OtelSdkSingleton.start({
            serviceName:    this._serviceName,
            serviceVersion: this._serviceVersion,
            prometheus:     this._prometheus?.enabled ? this._prometheus : (this._prometheus?.enabled === false ? { enabled: false } : null),
        });
        this._sdk = sdk;

        const { trace, metrics } = require('@opentelemetry/api');
        this._tracer = trace.getTracer(this._serviceName, this._serviceVersion);
        const meter  = metrics.getMeter(this._serviceName, this._serviceVersion);
        this._createInstruments(meter);
        return this;
    }

    /**
     * Creates every instrument of the catalog (MetricCatalog.js). Separate
     * from init() so tests can pass a fake meter.
     * @param {object} meter - OTel Meter.
     */
    _createInstruments(meter) {
        this._meter = meter;
        this._counters = {};
        this._histograms = {};
        for (const [name, def] of Object.entries(MetricCatalog.INSTRUMENTS)) {
            const options = { description: def.description, ...(def.unit ? { unit: def.unit } : {}) };
            if (def.kind === 'counter') this._counters[name] = meter.createCounter(def.otelName, options);
            if (def.kind === 'histogram') this._histograms[name] = meter.createHistogram(def.otelName, options);
        }
    }

    /**
     * Registers an observable gauge read at every export (e.g. circuit breaker
     * states). The callback returns `[{ value, attrs }]`; it must be cheap and
     * never throw (errors are swallowed).
     * @param {string} name - A catalog name of kind 'gauge' (e.g. 'circuit.state').
     * @param {Function} callback
     */
    observeGauge(name, callback) {
        const def = MetricCatalog.INSTRUMENTS[name];
        if (!this._meter || def?.kind !== 'gauge') return;
        try {
            const gauge = this._meter.createObservableGauge(def.otelName, { description: def.description, ...(def.unit ? { unit: def.unit } : {}) });
            gauge.addCallback((result) => {
                try {
                    for (const { value, attrs } of callback() ?? []) result.observe(value, MetricCatalog.filterAttributes(name, attrs));
                } catch { /* never breaks the export */ }
            });
        } catch { /* telemetry never throws */ }
    }

    /**
     * @param {string} name
     * @param {object} [attributes]
     * @param {object|string} [parent] - Either a span wrapper previously returned
     *                                by startSpan() (its `_otelSpan` becomes the
     *                                parent context), or a W3C `traceparent` string
     *                                from another process.
     *                                Orchestrator calls span independent async
     *                                invocations rather than a nested call stack —
     *                                there is no ambient active() context to rely on,
     *                                so the parent always has to be passed explicitly.
     */
    startSpan(name, attributes = {}, parent = null) {
        if (!this._tracer) return new NoopSpan();
        const { trace, context } = require('@opentelemetry/api');
        let parentCtx = context.active();
        if (parent?._otelSpan) {
            parentCtx = trace.setSpan(context.active(), parent._otelSpan);
        } else if (typeof parent === 'string') {
            const remoteSpanContext = this._parseTraceParent(parent);
            if (remoteSpanContext) parentCtx = trace.setSpanContext(context.active(), remoteSpanContext);
        }
        const span = this._tracer.startSpan(name, { attributes }, parentCtx);
        const wrapper = {
            _otelSpan:       span,
            setAttribute:    (k, v) => { span.setAttribute(k, v); return wrapper; },
            setStatus:       (code)  => {
                try {
                    const { SpanStatusCode } = require('@opentelemetry/api');
                    span.setStatus({ code: code === 'ERROR' ? SpanStatusCode.ERROR : SpanStatusCode.OK });
                } catch {}
                return wrapper;
            },
            recordException: (err) => { span.recordException(err); return wrapper; },
            addEvent:        (evtName, attrs) => { span.addEvent(evtName, attrs); return wrapper; },
            end:             ()    => span.end(),
        };
        return wrapper;
    }

    /**
     * Serializes a span's context as a W3C `traceparent` string
     * (`00-{traceId}-{spanId}-{flags}`), so it can travel across a process
     * boundary (e.g. in A2A delegation task metadata) and be passed as `parent`
     * to a later startSpan() call on the receiving side.
     * @param {object} span - Wrapper previously returned by startSpan().
     * @returns {string|null}
     */
    getTraceParent(span) {
        const sc = span?._otelSpan?.spanContext?.();
        if (!sc) return null;
        const flags = sc.traceFlags.toString(16).padStart(2, '0');
        return `00-${sc.traceId}-${sc.spanId}-${flags}`;
    }

    /**
     * @param {string} traceparent - `{version}-{traceId}-{spanId}-{flags}`
     * @returns {object|null} A remote SpanContext, or null if malformed.
     */
    _parseTraceParent(traceparent) {
        const m = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(traceparent ?? '');
        if (!m) return null;
        const [, , traceId, spanId, flags] = m;
        return { traceId, spanId, traceFlags: parseInt(flags, 16), isRemote: true };
    }

    recordMetric(name, value, attrs = {}) {
        try {
            if (!Number.isFinite(value)) return;
            // Only low-cardinality labels reach the backend (see MetricCatalog.ALLOWED_ATTRIBUTES).
            const safe = MetricCatalog.filterAttributes(name, attrs);
            this._counters[name]?.add(value, safe);
            this._histograms[name]?.record(value, safe);
        } catch {}
    }

    async flush() {
        try { await this._sdk?.shutdown(); } catch {}
    }
}

module.exports =  /** @type {any} */ (OtelTelemetryAdapter);