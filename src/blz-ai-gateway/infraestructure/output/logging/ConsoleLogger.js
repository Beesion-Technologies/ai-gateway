// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ILogger = require('../../../application/ports/logging/ILogger.js');
const LogOutput = require('../../../application/helper/LogOutput.js');
const { LEVELS, normalizeLevel, normalizeLevels } = require('./LogLevels.js');

/**
 * ConsoleLogger — default logging adapter (`logging.adapter: console`, or no
 * `logging` block at all).
 *
 * Keeps the output the codebase has always had — `[Module] message` through
 * console.log/warn/error — so deployments that don't configure logging see no
 * change. Fields passed explicitly are printed after the message; request
 * context (correlation id) is not added here: that is what `pino` is for.
 */
module.exports = class ConsoleLogger extends ILogger {

    /**
     * @param {object} [opts]
     * @param {string} [opts.level='info']
     * @param {object} [opts.levels]  - Per-module override, e.g. { LlmProvider: 'debug' }.
     * @param {'stdout'|'stderr'} [opts.output='stdout'] - `stderr` sends every level to console.error.
     * @param {object} [opts.console] - Injected console (tests).
     */
    constructor({ level = 'info', levels = {}, output = 'stdout', console: out = console } = {}) {
        super();
        this._level = normalizeLevel(level);
        this._levels = normalizeLevels(levels);
        this._output = output === 'stderr' ? 'stderr' : 'stdout';
        this._console = out;
    }

    isLevelEnabled(level, module) {
        const threshold = (module && this._levels[module]) || this._level;
        return LEVELS[level] >= LEVELS[threshold];
    }

    log(level, module, msg, fields) {
        if (!this.isLevelEnabled(level, module)) return;
        const line = module ? `[${module}] ${msg}` : msg;
        const args = fields && Object.keys(fields).length ? [line, fields.err && Object.keys(fields).length === 1 ? fields.err : fields] : [line];
        // stdout reserved by a stdio protocol transport (LogOutput) → everything to stderr.
        const toStderr = this._output === 'stderr' || LogOutput.isStdoutReserved();
        const write = level === 'error' || toStderr ? this._console.error
            : level === 'warn' ? this._console.warn
                : this._console.log;
        write.apply(this._console, args);
    }
};
