// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const TelemetryResolver = require('./TelemetryResolver');
const NoopTelemetryAdapter = require('../output/telemetry/NoopTelemetryAdapter');

describe('TelemetryResolver', () => {
    test('defaults to NoopTelemetryAdapter when no config is given', async () => {
        expect(await TelemetryResolver.build()).toBeInstanceOf(NoopTelemetryAdapter);
        expect(await TelemetryResolver.build({})).toBeInstanceOf(NoopTelemetryAdapter);
    });

    test('adapter: "noop" builds a NoopTelemetryAdapter explicitly', async () => {
        const adapter = await TelemetryResolver.build({ adapter: 'noop' });
        expect(adapter).toBeInstanceOf(NoopTelemetryAdapter);
    });

    test('adapter is case-insensitive', async () => {
        const adapter = await TelemetryResolver.build({ adapter: 'NOOP' });
        expect(adapter).toBeInstanceOf(NoopTelemetryAdapter);
    });

    test('unknown adapter throws listing the available adapters', async () => {
        await expect(TelemetryResolver.build({ adapter: 'bogus' }))
            .rejects.toThrow('Unknown telemetry adapter "bogus". Available: noop, otel');
    });

    // OtelTelemetryAdapter.init() reaches out to build a real NodeSDK — not
    // exercised here (no @opentelemetry/* packages guaranteed installed in
    // every consumer). GatewayFactory.buildTelemetry()
    // already covers that adapter's own construction/init elsewhere.
});
