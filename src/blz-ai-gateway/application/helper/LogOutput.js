// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * LogOutput — where log lines may be written.
 *
 * A process serving a protocol over stdio (AiGatewayStdioAdapter,
 * McpServerStdioAdapter, AgentServerStdioAdapter) owns stdout: a single log
 * line there corrupts the JSON-RPC/MCP stream. Those adapters call
 * reserveStdout() when they start, and from then on every logging adapter
 * writes everything — info included — to stderr.
 *
 * Process-wide and one-way: once reserved, stdout stays reserved.
 */
let stdoutReserved = false;

module.exports = class LogOutput {

    /** Marks stdout as owned by a stdio protocol transport. */
    static reserveStdout() {
        stdoutReserved = true;
    }

    /** @returns {boolean} */
    static isStdoutReserved() {
        return stdoutReserved;
    }

    /**
     * The stream a logger configured for `output` must write to right now.
     * @param {'stdout'|'stderr'} [output='stdout']
     * @returns {NodeJS.WriteStream}
     */
    static stream(output = 'stdout') {
        return output === 'stderr' || stdoutReserved ? process.stderr : process.stdout;
    }

    /** Tests only. */
    static _reset() {
        stdoutReserved = false;
    }
};
