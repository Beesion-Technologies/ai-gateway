// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/** Shared level table for the logging adapters (same numbers pino uses). */
const LEVELS = Object.freeze({ trace: 10, debug: 20, info: 30, warn: 40, error: 50, silent: Infinity });

function normalizeLevel(level, fallback = 'info') {
    const key = typeof level === 'string' ? level.toLowerCase() : null;
    return key && Object.prototype.hasOwnProperty.call(LEVELS, key) ? key : fallback;
}

/**
 * Validates a `{ module: level }` map; unknown levels throw so a typo in
 * config is found at startup instead of silently logging at the default level.
 */
function normalizeLevels(levels = {}) {
    const out = {};
    for (const [module, level] of Object.entries(levels ?? {})) {
        const key = typeof level === 'string' ? level.toLowerCase() : null;
        if (!key || !Object.prototype.hasOwnProperty.call(LEVELS, key)) {
            throw new Error(`[logging] invalid level "${level}" for module "${module}". Available: ${Object.keys(LEVELS).join(', ')}`);
        }
        out[module] = key;
    }
    return out;
}

module.exports = { LEVELS, normalizeLevel, normalizeLevels };
