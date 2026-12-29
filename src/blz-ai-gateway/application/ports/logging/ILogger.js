// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * ILogger — logging port. Implementations live in infraestructure/output/logging/.
 *
 * Application code never uses an ILogger directly: it calls the module-level
 * facade `Log.get('Module')` (application/helper/Log.js), which forwards to
 * the configured adapter. That keeps loggers out of every constructor.
 *
 * Contract:
 *   - NEVER throw into the caller.
 *   - `fields` are already plain values; implementations must not log secrets
 *     (adapters with structured output also apply a redact list as a safety net).
 *
 * Levels, lowest to highest: trace, debug, info, warn, error.
 */
module.exports = class ILogger {
    /**
     * @param {'trace'|'debug'|'info'|'warn'|'error'} level
     * @param {string|null} module - e.g. 'Orchestrator'.
     * @param {string} msg
     * @param {object} [fields]
     */
    log(level, module, msg, fields) {}

    /** @returns {boolean} Whether `level` would be written for `module`. */
    isLevelEnabled(level, module) { return true; }

    /** Flushes buffered output, if any (e.g. before process exit). */
    async flush() {}
};
