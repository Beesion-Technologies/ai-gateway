// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// @ts-nocheck
'use strict';

/**
 * OtelSdkSingleton — process-wide NodeSDK bootstrap, safe to call more than
 * once and safe to call as the very first statement of an entrypoint file.
 *
 * Node's auto-instrumentation (mongodb/redis/http/undici/axios/ws) only
 * patches a module if the SDK is started BEFORE that module is first
 * require()d. `blz-agent-server/server.js` and `blz-mcp-restserver/server.js`
 * both require() their Mongo/Redis/HTTP-using builders at the top of the
 * file, before their main() even runs — so telemetry has to be bootstrapped
 * earlier than GatewayFactory.buildTelemetry()/TelemetryResolver.build()
 * (which only run later, inside main()) can manage on their own.
 *
 * This module is required by its identical absolute path from every
 * sub-package (blz-agent-server, blz-mcp-restserver, blz-ai-gateway itself),
 * so Node's require cache naturally makes it one true singleton per process
 * — which also covers the real deployment topology where blz-agent-server's
 * server.js builds an in-process AiGateway: both the
 * early startFromEnv() call and the later OtelTelemetryAdapter.init() call
 * share this same `_sdk`, so the SDK is only ever started once.
 */

let _sdk = null;
let _prometheus = null; // { port, host } when a Prometheus endpoint was started with the SDK

function _buildSdk({ serviceName, serviceVersion, prometheus = null }) {
    const { NodeSDK }                       = require('@opentelemetry/sdk-node');
    const { resourceFromAttributes }        = require('@opentelemetry/resources');
    const { ATTR_SERVICE_NAME,
            ATTR_SERVICE_VERSION }          = require('@opentelemetry/semantic-conventions');
    const { PeriodicExportingMetricReader } = require('@opentelemetry/sdk-metrics');
    const { getNodeAutoInstrumentations }   = require('@opentelemetry/auto-instrumentations-node');

    // The wire protocol must match what's actually listening on
    // OTEL_EXPORTER_OTLP_ENDPOINT: a collector's gRPC port (commonly 4317)
    // rejects a plain HTTP/1.1 POST with "Parse Error: Expected HTTP/, RTSP/
    // or ICE/" (it replies with a raw HTTP/2 SETTINGS frame the
    // http/protobuf exporter can't parse). Honor the same
    // OTEL_EXPORTER_OTLP_{TRACES,METRICS}_PROTOCOL/OTEL_EXPORTER_OTLP_PROTOCOL
    // vars a K8s auto-instrumentation sidecar would, instead of always
    // building the HTTP exporter.
    const tracesProtocol  = process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL || process.env.OTEL_EXPORTER_OTLP_PROTOCOL || 'http/protobuf';
    const metricsProtocol = process.env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL || process.env.OTEL_EXPORTER_OTLP_PROTOCOL || 'http/protobuf';
    const OTLPTraceExporter  = (tracesProtocol === 'grpc'
        ? require('@opentelemetry/exporter-trace-otlp-grpc')
        : require('@opentelemetry/exporter-trace-otlp-http')).OTLPTraceExporter;
    const OTLPMetricExporter = (metricsProtocol === 'grpc'
        ? require('@opentelemetry/exporter-metrics-otlp-grpc')
        : require('@opentelemetry/exporter-metrics-otlp-http')).OTLPMetricExporter;

    return new NodeSDK({
        resource: resourceFromAttributes({
            [ATTR_SERVICE_NAME]:    serviceName,
            [ATTR_SERVICE_VERSION]: serviceVersion,
        }),
        traceExporter: new OTLPTraceExporter(),
        // OTLP push (Alloy/collector → Mimir/Prometheus) and, optionally, a pull endpoint
        // GET http://<host>:<port>/metrics for a Prometheus/ServiceMonitor scrape.
        metricReaders: [
            new PeriodicExportingMetricReader({
                exporter:             new OTLPMetricExporter(),
                exportIntervalMillis: 15_000,
            }),
            ...(prometheus ? [new (require('@opentelemetry/exporter-prometheus').PrometheusExporter)({ port: prometheus.port, host: prometheus.host, endpoint: '/metrics' })] : []),
        ],
        // Free spans for Mongo/Redis/outbound HTTP — fs instrumentation
        // disabled, it's noisy and rarely useful here.
        instrumentations: [getNodeAutoInstrumentations({
            '@opentelemetry/instrumentation-fs': { enabled: false },
        })],
    });
}

/** BEE_AI_PROMETHEUS_PORT=9464 (and BEE_AI_PROMETHEUS_HOST): the same endpoint for entrypoints that start the SDK from env. */
function _prometheusFromEnv() {
    const port = process.env.BEE_AI_PROMETHEUS_PORT;
    return port ? { port: Number(port), host: process.env.BEE_AI_PROMETHEUS_HOST ?? '0.0.0.0' } : null;
}

module.exports = {
    /**
     * Builds and starts the NodeSDK if one hasn't been started yet in this
     * process; otherwise returns the already-running instance untouched.
     * Synchronous — NodeSDK#start() registers instrumentations synchronously
     * (exporter connections are established lazily on first export).
     *
     * @param {object} [opts]
     * @param {string} [opts.serviceName='ai-gateway']
     * @param {string} [opts.serviceVersion='0.0.0']
     * @returns {object} The running NodeSDK instance.
     */
    start({ serviceName = 'ai-gateway', serviceVersion = '0.0.0', prometheus = null } = {}) {
        const wanted = prometheus?.enabled === false ? null : (prometheus ?? _prometheusFromEnv());
        if (_sdk) {
            if (wanted && !_prometheus) {
                require('../../../application/helper/Log.js').get('OtelSdkSingleton')
                    .warn('telemetry.prometheus is configured but the SDK was already started without it (startFromEnv) — set BEE_AI_PROMETHEUS_PORT for the entrypoint instead');
            }
            return _sdk;
        }
        _prometheus = wanted ? { port: Number(wanted.port ?? 9464), host: wanted.host ?? '0.0.0.0' } : null;
        _sdk = _buildSdk({ serviceName, serviceVersion, prometheus: _prometheus });
        _sdk.start();
        return _sdk;
    },

    /**
     * Env-driven bootstrap for entrypoint files — call as the literal first
     * statement, before any other require(). No-ops unless
     * TELEMETRY_ADAPTER=otel.
     *
     * @param {object} [defaults]
     * @param {string} [defaults.serviceName]
     * @param {string} [defaults.serviceVersion]
     * @returns {object|null} The running NodeSDK instance, or null if telemetry is off.
     */
    startFromEnv({ serviceName, serviceVersion } = {}) {
        const adapter = (process.env.TELEMETRY_ADAPTER || 'noop').toLowerCase();
        if (adapter !== 'otel') return null;
        return this.start({
            serviceName:    process.env.OTEL_SERVICE_NAME || serviceName,
            serviceVersion,
        });
    },

    /** @returns {{ port: number, host: string }|null} The Prometheus endpoint, if one is serving. */
    prometheus() {
        return _prometheus;
    },

    /** @returns {boolean} Whether the SDK has already been started in this process. */
    isStarted() {
        return _sdk !== null;
    },

    async flush() {
        try { await _sdk?.shutdown(); } catch { /* best-effort */ }
    },
};
