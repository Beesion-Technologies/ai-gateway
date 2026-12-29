// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('AiGatewayStdioAdapter');
const LogOutput = require('../../../application/helper/LogOutput.js');
const readline              = require('readline');
const AiGatewayDispatcher   = require('./AiGatewayDispatcher');

/**
 * AiGatewayStdioAdapter — stdio transport adapter for AiGateway.
 *
 * Reads JSON-RPC lines from stdin, writes responses to stdout.
 * Suitable for clients using AiGatewayClientStdio.
 *
 * No authentication is performed — stdio processes are launched by a trusted
 * host. Pass a fixed `metadata` object at construction time to identify the
 * process for authorization and audit purposes.
 * for the { origin, connection, hopCount, taskId } shape every other
 * transport produces; this adapter has no JWT to parse, so the caller must
 * supply it directly.
 *
 * Usage:
 *   const adapter = new AiGatewayStdioAdapter({
 *     aiGateway,
 *     metadata: {
 *       origin: { sessionId: null, username: 'system', roles: ['admin'] },
 *       connection: null,
 *       hopCount: 0,
 *       taskId: null
 *     }
 *   });
 *   await adapter.start();
 */
module.exports = class AiGatewayStdioAdapter {

    /**
     * @param {object} opts
     * @param {object} opts.aiGateway
     * @param {object} [opts.metadata={}]           - Fixed identity metadata for all calls.
     * @param {stream.Readable} [opts.input=process.stdin]
     * @param {stream.Writable} [opts.output=process.stdout]
     */
    constructor({ aiGateway, metadata = {}, input = process.stdin, output = process.stdout }) {
        this._dispatcher = new AiGatewayDispatcher(aiGateway);
        this._metadata   = metadata;
        this._input      = input;
        this._output     = output;
        this._rl         = null;
    }

    // ─── Lifecycle ─────────────────────────────────────────────────────────────

    async start() {
        // stdout carries the protocol from now on: every log line goes to stderr.
        LogOutput.reserveStdout();
        this._rl = readline.createInterface({ input: this._input, terminal: false, crlfDelay: Infinity });

        this._rl.on('line', async (line) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            let msg;
            try { msg = JSON.parse(trimmed); }
            catch { this._write({ id: null, error: 'Invalid JSON' }); return; }
            const response = await this._dispatcher.handle(msg, this._metadata, { transport: 'stdio' });
            this._write(response);
        });

        this._rl.on('close', () => log.info('stdin closed'));
        log.info('ready on stdio');
    }

    async stop() {
        if (!this._rl) return;
        this._rl.close();
        this._rl = null;
    }

    _write(obj) {
        this._output.write(JSON.stringify(obj) + '\n');
    }
};