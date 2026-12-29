// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Log — module-level logging facade.
 *
 *   const log = require('../helper/Log.js').get('Orchestrator');
 *   log.info('task started', { taskId });
 *   log.error('provider call failed', err);           // an Error goes under `err`
 *
 * Forwards to whichever ILogger adapter is configured (Log.configure), resolved
 * at call time — so a module can take its logger at require time, before the
 * gateway has read its config. Until configured, the default writes through
 * the console exactly as `console.*` did (no visible change).
 *
 * The adapter is process-wide: when several components run in one process
 * (labs: gateway + agent server + MCP REST server), the last one configured
 * with a `logging` block wins.
 *
 * Never throws: a failing adapter falls back to console.error once per call.
 */

const LEVEL_NAMES = ['trace', 'debug', 'info', 'warn', 'error'];

let adapter = null;
const loggers = new Map();

function defaultAdapter() {
    // Lazy require keeps application/ free of a load-time dependency on infraestructure/.
    const ConsoleLogger = require('../../infraestructure/output/logging/ConsoleLogger.js');
    return new ConsoleLogger();
}

function normalizeFields(fields) {
    if (fields === undefined || fields === null) return undefined;
    if (fields instanceof Error) return { err: fields };
    if (typeof fields !== 'object') return { value: fields };
    return fields;
}

function emit(level, module, msg, fields) {
    try {
        if (!adapter) adapter = defaultAdapter();
        adapter.log(level, module, typeof msg === 'string' ? msg : String(msg), normalizeFields(fields));
    } catch (err) {
        try { console.error(`[Log] logging adapter failed: ${err?.message}`); } catch { /* nothing left to do */ }
    }
}

class ModuleLogger {
    constructor(module) {
        this.module = module;
        for (const level of LEVEL_NAMES) {
            this[level] = (msg, fields) => emit(level, this.module, msg, fields);
        }
    }

    /** @returns {boolean} Whether `level` is enabled for this module (skip building costly fields). */
    isLevelEnabled(level) {
        try {
            if (!adapter) adapter = defaultAdapter();
            return adapter.isLevelEnabled(level, this.module);
        } catch {
            return true;
        }
    }
}

module.exports = class Log {

    /**
     * @param {string} module - e.g. 'Orchestrator'. Shown as `[Module]` (console) or `module` (JSON).
     * @returns {ModuleLogger}
     */
    static get(module) {
        let logger = loggers.get(module);
        if (!logger) {
            logger = new ModuleLogger(module);
            loggers.set(module, logger);
        }
        return logger;
    }

    /**
     * Sets the process-wide adapter. `null` restores the console default.
     * @param {import('../ports/logging/ILogger.js')|null} next
     */
    static configure(next) {
        adapter = next ?? null;
    }

    /** @returns {object|null} The configured adapter (null = console default not yet created). */
    static get adapter() {
        return adapter;
    }

    /** Flushes the adapter's buffered output (call before process exit). */
    static async flush() {
        try { await adapter?.flush?.(); } catch { /* never throws */ }
    }
};
