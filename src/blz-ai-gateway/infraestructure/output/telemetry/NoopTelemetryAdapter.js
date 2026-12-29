// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ITelemetryAdapter = require('../../../application/ports/telemetry/ITelemetryAdapter.js');
const NoopSpan          = require('../../../application/ports/telemetry/NoopSpan.js');

/**
 * NoopTelemetryAdapter — default telemetry adapter.
 * All operations are no-ops. Zero overhead. Safe for all environments.
 * Used when config.telemetry.adapter = 'noop' (default).
 */
class NoopTelemetryAdapter extends ITelemetryAdapter {
    startSpan()    { return new NoopSpan(); }
    recordMetric() {}
    observeGauge() {}
    async flush()  {}
}

module.exports = NoopTelemetryAdapter;