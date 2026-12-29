// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('AgentServerStdioAdapter');
const LogOutput = require('../../../application/helper/LogOutput.js');
const readline              = require('readline');
const AgentServerDispatcher = require('./AgentServerDispatcher');

/**
 * AgentServerStdioAdapter — stdio transport adapter for any IAgentServer.
 *
 * Reads JSON lines from stdin, writes JSON responses to stdout.
 * Suitable for clients using AgentStdioClient.
 *
 * Usage:
 *   const adapter = new AgentServerStdioAdapter({ agentServer });
 *   await adapter.start();
 */
module.exports = class AgentServerStdioAdapter {

  /**
   * @param {object} opts
   * @param {object} opts.agentServer
   * @param {stream.Readable} [opts.input=process.stdin]
   * @param {stream.Writable} [opts.output=process.stdout]
   */
  constructor({ agentServer, input = process.stdin, output = process.stdout }) {
    this._dispatcher = new AgentServerDispatcher(agentServer);
    this._input      = input;
    this._output     = output;
    this._rl         = null;
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async start() {
      // stdout carries the protocol from now on: every log line goes to stderr.
      LogOutput.reserveStdout();
    this._rl = readline.createInterface({ input: this._input, terminal: false, crlfDelay: Infinity });

    // _write() below has no error handling of its own — a write after the
    // parent process has closed the pipe (e.g. a handler that resolves long
    // after the caller gave up and exited) emits an uncaught 'error' (EPIPE)
    // that crashes the whole process. Swallow it here instead.
    this._output.on('error', (err) => log.error(`stdout write error: ${err.message}`));

    this._rl.on('line', async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try { msg = JSON.parse(trimmed); }
      catch { this._write({ id: null, error: 'Invalid JSON' }); return; }
      const response = await this._dispatcher.handle(msg);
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

  // ─── Utilities ─────────────────────────────────────────────────────────────

  _write(obj) {
    this._output.write(JSON.stringify(obj) + '\n');
  }
};