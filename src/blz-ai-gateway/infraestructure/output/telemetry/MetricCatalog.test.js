// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const MetricCatalog = require('./MetricCatalog');
const OtelTelemetryAdapter = require('./OtelTelemetryAdapter');

function fakeMeter() {
    const created = {};
    const instrument = (kind) => (name) => (created[name] = { kind, add: jest.fn(), record: jest.fn(), addCallback: jest.fn() });
    return { created, createCounter: jest.fn(instrument('counter')), createHistogram: jest.fn(instrument('histogram')), createObservableGauge: jest.fn(instrument('gauge')) };
}

describe('MetricCatalog', () => {
    beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
    afterEach(() => jest.restoreAllMocks());

    test('filterAttributes keeps low-cardinality labels and drops the rest', () => {
        expect(MetricCatalog.filterAttributes('llm.requests', {
            model: 'm', provider: 'Claude', status: 'ok', stream: false, username: 'jdoe', taskId: 't1', correlationId: 'c', agentName: undefined,
        })).toEqual({ model: 'm', provider: 'Claude', status: 'ok', stream: false });
    });

    test('every existing recordMetric name has an instrument', () => {
        for (const name of ['llm.call', 'llm.tokens', 'llm.latency_ms', 'tool.call', 'tool.error', 'tool.duration_ms', 'task.duration_ms',
            'auth.denied', 'agent.delegation', 'hop_limit.exceeded', 'llm.requests', 'llm.errors', 'llm.ttft_ms', 'llm.output_tps',
            'usage.write_errors', 'usage.dropped']) {
            expect(MetricCatalog.INSTRUMENTS[name]).toBeDefined();
        }
    });
});

describe('OtelTelemetryAdapter instruments', () => {
    beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
    afterEach(() => jest.restoreAllMocks());

    test('creates the catalog and records with filtered attributes', () => {
        const meter = fakeMeter();
        const adapter = new OtelTelemetryAdapter({ serviceName: 'test' });
        adapter._createInstruments(meter);
        expect(meter.created['gateway.llm.requests'].kind).toBe('counter');
        expect(meter.created['gateway.llm.ttft'].kind).toBe('histogram');

        adapter.recordMetric('llm.requests', 1, { provider: 'Claude', status: 'ok', username: 'jdoe' });
        expect(meter.created['gateway.llm.requests'].add).toHaveBeenCalledWith(1, { provider: 'Claude', status: 'ok' });
        adapter.recordMetric('llm.ttft_ms', NaN, {});
        expect(meter.created['gateway.llm.ttft'].record).not.toHaveBeenCalled();
        expect(() => adapter.recordMetric('unknown.metric', 1, {})).not.toThrow();
    });

    test('observeGauge registers a callback that observes each value', () => {
        const meter = fakeMeter();
        const adapter = new OtelTelemetryAdapter({ serviceName: 'test' });
        adapter._createInstruments(meter);
        adapter.observeGauge('circuit.state', () => [{ value: 2, attrs: { provider: 'Claude' } }]);
        const gauge = meter.created['gateway.circuit.state'];
        const result = { observe: jest.fn() };
        gauge.addCallback.mock.calls[0][0](result);
        expect(result.observe).toHaveBeenCalledWith(2, { provider: 'Claude' });

        adapter.observeGauge('llm.call', () => []); // not a gauge → ignored
        expect(meter.createObservableGauge).toHaveBeenCalledTimes(1);
    });
});
