// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('AgentStdioClient');
const fs       = require('fs');
const os       = require('os');
const path     = require('path');
const { spawn }  = require('child_process');
const readline   = require('readline');
const Helpers    = require('@beesionllc/commons').Helpers;

/**
 * AgentStdioClient — A2A protocol client over stdio.
 * Spawns a child process running AgentServerStdioAdapter.
 *
 * Usage:
 *   const client = new AgentStdioClient({ command: 'node', args: ['./server.js'] });
 *   await client.connect();
 *   const task = await client.sendTask({ message: { ... } });
 *   await client.close();
 *
 * NPM private registry (npmrc):
 *   When the agent package is hosted in a private npm registry,
 *   pass an `npmrc` array of { key, value } objects with the required npm config entries.
 *   A temporary .npmrc file will be generated at runtime and passed to
 *   npx via npm_config_userconfig — no filesystem setup required.
 *
 *   Example:
 *   [
 *     { key: '@myscope:registry', value: 'https://my-npm.example.com/repository/npm/' },
 *     { key: '//my-npm.example.com/repository/npm/:_auth', value: 'base64(user:password)' },
 *     { key: '//my-npm.example.com/repository/npm/:always-auth', value: 'true' }
 *   ]
 *
 * Timeout:
 *   Controlled via the `timeout` constructor option (ms, default 120 000).
 *   Applied to every RPC call. A call that gets no response within the
 *   timeout rejects with a clear error; the pending entry is removed.
 */
module.exports = class AgentStdioClient {

  /**
   * @param {object}   opts
   * @param {string}   opts.command
   * @param {string[]|Array<{key:string,value:string}>} [opts.args=[]]
   * @param {Array<{key:string,value:string}>} [opts.env=[]]    - Environment variables for the child process
   * @param {Array<{key:string,value:string}>} [opts.npmrc=[]]  - npm config entries for private registry auth
   * @param {string}   [opts.cwd=process.cwd()]
   * @param {number}   [opts.timeout=120000]                    - RPC call timeout in ms
   */
  constructor({ command, args = [], env = [], npmrc = [], cwd = process.cwd(), timeout = 120000 }) {
    this._command      = command;
    this._args         = args;
    this._env          = env;
    this._npmrc        = npmrc;
    this._cwd          = cwd;
    this._timeout      = timeout;
    this._process      = null;
    this._rl           = null;
    this._pending      = new Map();   // id → { resolve, reject, timer }
    this._requestId    = 0;
    this._tmpNpmrcPath = null;
  }

  get isConnected() { return this._process !== null; }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async connect() {
    if (this._process) return;

    const npmrc = Helpers.resolveEnvDeep(this._npmrc);
    const _env  = Helpers.resolveEnvDeep(this._env);
    const _args = Helpers.resolveEnvDeep(this._args);

    const soldEnv = Array.isArray(_env) && _env.length > 0
      ? _env.map(e => ({ [e.key]: e.value })).reduce((a, b) => ({ ...a, ...b }), {})
      : {};
    const env = { ...process.env, ...soldEnv };

    let cwd = this._cwd;

    // Write temporary .npmrc for private registry auth if needed.
    // Cleaned up in finally to avoid orphaned files if spawn fails.
    if (Array.isArray(npmrc) && npmrc.length > 0) {
      const content = npmrc.map(p => `${p.key}=${p.value}`).join(os.EOL) + os.EOL;
      this._tmpNpmrcPath = path.join(os.tmpdir(), `.npmrc_agent_${Date.now()}_${Math.random().toString(36).slice(2)}`);
      fs.writeFileSync(this._tmpNpmrcPath, content, 'utf8');
      env.npm_config_userconfig = this._tmpNpmrcPath;
      cwd = os.tmpdir();  // avoid local .npmrc interference
    }

    try {
      this._process = spawn(this._command, _args, {
        stdio: ['pipe', 'pipe', 'inherit'],
        env,
        cwd
      });

      this._rl = readline.createInterface({ input: this._process.stdout, terminal: false, crlfDelay: Infinity });
      this._rl.on('line', (line) => this._onLine(line));

      const child = this._process;
      // Only for the child in use: a late event of the previous one says nothing about the new one.
      const ended = (reason) => {
        if (this._process !== child) return;
        this._process = null;
        this._rejectAll(reason);
        this._cleanupTmpNpmrc();
      };
      child.on('error', (err) => { log.error('process error', { err }); ended(err.message); }); // e.g. it could not be started
      child.stdin.on('error', (err) => ended(err.message)); // it closed its input or died: without a listener this ends the gateway
      child.on('exit', (code) => { log.warn(`process exited with code ${code}`, { code }); ended(`Process exited with code ${code}`); });
    } catch (err) {
      this._process = null;
      this._cleanupTmpNpmrc();
      throw err;
    }
  }

  async close() {
    if (!this._process) return;
    this._rl?.close();
    this._process.stdin.end();
    this._process.kill();
    this._process = null;
    this._cleanupTmpNpmrc();
  }

  // ─── Agent management ──────────────────────────────────────────────────────

  async saveAgent(config)          { return this._rpc('agents.saveAgent',  { config }); }
  async deleteAgent(agentName)     { return this._rpc('agents.deleteAgent',{ agentName }); }
  async getAgent(agentName)        { return this._rpc('agents.getAgent',   { agentName }); }

  // ─── Discovery ─────────────────────────────────────────────────────────────

  async getCard(agentName)         { return this._rpc('agents.getCard',  { agentName }); }
  async listCards({ limit, offset } = {}) { return this._rpc('agents.listCards', { limit, offset }); }
  async welcome(agentName, skill, data = {}) {
    const r = await this._rpc('agents.welcome', { agentName, skill, data });
    return r?.welcome || r || '';
  }

  // ─── Task lifecycle ─────────────────────────────────────────────────────────

  async sendTask(payload)          { return this._rpc('tasks.send',        { payload }); }
  async getTask(taskId)            { return this._rpc('tasks.get',         { taskId }); }
  async cancelTask(taskId)         { return this._rpc('tasks.cancel',      { taskId }); }
  async failTask(taskId, errorMessage) { return this._rpc('tasks.fail',    { taskId, errorMessage }); }
  async deleteTask(taskId)         { return this._rpc('tasks.delete',      { taskId }); }
  async replyTask(taskId, payload) { return this._rpc('tasks.reply',       { taskId, payload }); }

  // ─── Trace ─────────────────────────────────────────────────────────────────

  async getTrace(taskId)           { return this._rpc('tasks.getTrace',    { taskId }); }
  async deleteTrace(taskId)        { return this._rpc('tasks.deleteTrace', { taskId }); }

  // ─── Internals ─────────────────────────────────────────────────────────────

  async _rpc(method, params = {}) {
    if (!this._process) await this.connect();

    return new Promise((resolve, reject) => {
      if (!this._process) return reject(new Error('AgentStdioClient not connected'));

      const id  = ++this._requestId;
      const tid = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`AgentStdioClient request timeout (${this._timeout}ms): ${method}`));
      }, this._timeout);

      this._pending.set(id, { resolve, reject, timer: tid });
      this._process.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  _onLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    const pending = this._pending.get(msg.id);
    if (!pending) return;

    clearTimeout(pending.timer);
    this._pending.delete(msg.id);

    msg.error
      ? pending.reject(new Error(msg.error))
      : pending.resolve(msg.result);
  }

  _rejectAll(reason) {
    for (const { reject, timer } of this._pending.values()) {
      clearTimeout(timer);
      reject(new Error(`[AgentStdioClient] ${reason}`));
    }
    this._pending.clear();
  }

  /** Removes the temporary .npmrc file if one was created. */
  _cleanupTmpNpmrc() {
    if (this._tmpNpmrcPath) {
      try { fs.unlinkSync(this._tmpNpmrcPath); } catch (_) { }
      this._tmpNpmrcPath = null;
    }
  }
};