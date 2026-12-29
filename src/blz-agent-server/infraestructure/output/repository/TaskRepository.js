// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const BlzRedis = require('@blazedpath/commons').BlzRedis;
const BlzDatetimes = require('@blazedpath/commons').BlzDatetimes;
const BlzUuid = require('@blazedpath/commons').BlzUuid;

class TaskRepository {

  /**
   * @param {object} [connection={}]
   * @param {string} [connection.host]     - Redis host
   * @param {number} [connection.port]     - Redis port
   * @param {string} [connection.password] - Redis password (optional)
   * @param {boolean}[connection.tls]      - Enable TLS (optional)
   * @param {string} connection.prefix           - Key prefix e.g. 'agent:tasks:'
   */
  constructor({ prefix, ...connection } = {}) {
    if (!prefix) throw new Error('[TaskRepository] prefix is required');
    this._prefix     = prefix;
    this._connection = connection;
  }

  set Connection(connection) {
    this._connection = connection;
  }

  _key(taskId) {
    return `${this._prefix}:${taskId}`;
  }

  // ─── Create ───────────────────────────────────────────────────────────────

  /**
   * @param {object} task - { id?, agentName, username, skill, instruction, data, message }
   */
  async save(task) {
    const now = BlzDatetimes.now();
    const record = {
      ...task,  // preserve all incoming properties
      id: task.id || BlzUuid.uuid(),
      role: task.role || 'undefined',
      systemPrompt: task.systemPrompt || '',
      contentPrompt: task.contentPrompt || '',
      data: task.data || {},
      // message: task.message || {},
      messages: task.messages || [],
      status: { state: 'submitted', timestamp: now },
      artifacts: [],
      createdAt: now,
      updatedAt: now
    };

    await BlzRedis.redisSet(this._connection, this._key(record.id), JSON.stringify(record));
    return record;
  }

  // ─── Read ─────────────────────────────────────────────────────────────────

  async get(taskId) {
    const raw = await BlzRedis.redisGet(this._connection, this._key(taskId));
    return raw ? JSON.parse(raw) : null;
  }

  // ─── Status transitions ───────────────────────────────────────────────────

  async markWorking(taskId, turns, usage, ttl = 3600) {

    const task = await this.get(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);

    task.status = { state: 'working' };
    task.updatedAt = BlzDatetimes.now();
    task.turns = (task.turns || 0 ) + turns;
    // usage is the caller's live running total (AgentExecution.run()'s
    // accumulator) — passing it here keeps a poller's view of task.progress
    // current from the very start of each turn, instead of lagging behind
    // until the next updateRequestTools()/mark*() call persists it.
    if (usage) task.usage = usage;
    task.progress = { action: 'processing', data: { turns: `${task.turns + 1} of ${task.maxTurns}`, usage: task.usage }, timestamp: BlzDatetimes.now() };

    await this._set(task, ttl);
    return task;
  }

  /**
   * Marks task as "tool-required" — paused waiting for tool execution.
   * Mirrors input-required but for tool calls instead of user input.
   * Saves tool calls and conversation history so the caller can resume after executing tools.
   *
   * @param {string} taskId
   * @param {Array}  toolCalls  - [{ id, name, input, rawContent }] from the adapter
   * @param {Array}  messages   - history including the assistant tool-use turn
   * @param {number} [ttl=3600]
   */
  async markToolRequired(taskId, toolCalls = [], messages = [], ttl = 3600) {
    const task = await this.get(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);

    task.status = { state: 'tool-required', timestamp: BlzDatetimes.now() };
    task.progress = { action: 'tool required', data: { tools: toolCalls.map(p => ({ name: p.name, arguments: p.input })), usage: task.usage }, timestamp: BlzDatetimes.now() };
    task.toolCalls = toolCalls;   // pending tool calls for the caller to execute
    task.messages = messages;    // history to resume from after tool results are appended
    task.updatedAt = BlzDatetimes.now();

    await this._set(task, ttl);
    return task;
  }

  /**
   * @param {object} [warning] - The task completed but its result needs a caveat, e.g.
   *   `{ code: 'RESPONSE_TRUNCATED', message }` when the model stopped at max_tokens.
   *   Stored as `status.warning`.
   */
  async markCompleted(taskId, resultText, usage, ttl = 3600, warning = null) {
    const task = await this.get(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);

    task.status = { state: 'completed', ...(warning ? { warning } : {}) };
    // Apply the final usage BEFORE building progress — otherwise progress.data.usage
    // would echo the stale pre-completion value instead of the task's true total.
    if (usage) task.usage = usage;
    task.progress = { action: 'completed', data: { result: resultText, usage: task.usage }, timestamp: BlzDatetimes.now() };
    task.artifacts = [{ name: 'result', parts: [{ type: 'text', text: resultText }] }];
    task.updatedAt = BlzDatetimes.now();

    await this._set(task, ttl);
    return task;
  }

  /**
   * @param {object} [error] - Structured reason, e.g. an upstream 401 —
   *   `{ code, httpStatus, message, upstream }` (see AgentExecution's
   *   TaskUpstreamError). Stored as `status.error` so the task's consumer can
   *   react (refresh its token and call again) without parsing the message.
   */
  async markFailed(taskId, errorMessage, usage, ttl = 3600, error = null) {
    const task = await this.get(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);

    task.status = { state: 'failed', message: errorMessage, ...(error ? { error } : {}) };
    // See markCompleted() — apply usage before reading it into progress.
    if (usage) task.usage = usage;
    task.progress = { action: 'failed', data: { error: errorMessage, usage: task.usage }, timestamp: BlzDatetimes.now() };
    task.updatedAt = BlzDatetimes.now();

    await this._set(task, ttl);
    return task;
  }

  async markCancelled(taskId, ttl = 3600) {
    const task = await this.get(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);

    task.status = { state: 'cancelled' };
    task.progress = { action: 'cancelled', data: {}, timestamp: BlzDatetimes.now() };
    task.updatedAt = BlzDatetimes.now();

    await this._set(task, ttl);
  }

  /**
   * Marks task as "input-required" (A2A spec).
   * Saves the conversation history so the loop can resume after reply.
   *
   * @param {string}   taskId
   * @param {string}   question  - the question the agent is asking
   * @param {Array}    messages  - conversation history so far
   * @param {number}   [ttl=3600]
   */
  async markInputRequired(taskId, question, messages = [], usage, ttl = 3600) {
    const task = await this.get(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);

    task.status = { state: 'input-required', message: question };
    // See markCompleted() — apply usage before reading it into progress.
    if (usage) task.usage = usage;
    task.progress = { action: 'input required', data: { question, usage: task.usage }, timestamp: BlzDatetimes.now() };
    task.messages = messages;
    task.updatedAt = BlzDatetimes.now();
    await this._set(task, ttl);
    return task;
  }

  async updateRequestTools(taskId, requestToolsMessage, usage, ttl = 3600) {
    const task = await this.get(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);

    task.messages = [...task.messages, requestToolsMessage];
    task.status = { state: 'tool-required', timestamp: BlzDatetimes.now() };
    task.progress = { action: 'request tools', data: { tools: requestToolsMessage.tool_calls.map(p => ({ name: p.function.name, arguments: p.function.arguments })) }, timestamp: BlzDatetimes.now() };
    if (usage) task.usage = usage;
    task.updatedAt = BlzDatetimes.now();

    await this._set(task, ttl);
    return task;
  }

  async updateCallTool(taskId, action, data, ttl = 3600) {
    const task = await this.get(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);

    task.progress = { action, data, timestamp: BlzDatetimes.now() };
    await this._set(task, ttl);
    return task;

  }

  async updateToolsResult(taskId, toolResultMessages = [], ttl = 3600) {
    const task = await this.get(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);

    task.messages = [...task.messages, ...toolResultMessages];
    task.progress = { action: 'end call tools', data: {}, timestamp: BlzDatetimes.now() };
    task.updatedAt = BlzDatetimes.now();

    await this._set(task, ttl);
    return task;
  }

  /**
   * Overwrites the task's message history — used by AgentExecution's context
   * window guard to persist pruned messages before the next turn's request is
   * built (other update* methods re-read from storage, so an in-memory-only
   * mutation of task.messages would otherwise be lost).
   *
   * @param {string} taskId
   * @param {Array}  messages
   */
  async updateMessages(taskId, messages, ttl = 3600) {
    const task = await this.get(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);

    task.messages = messages;
    task.updatedAt = BlzDatetimes.now();

    await this._set(task, ttl);
    return task;
  }

  // ─── Delete ───────────────────────────────────────────────────────────────

  async delete(taskId) {
    await BlzRedis.redisDel(this._connection, this._key(taskId));
  }

  async _set(task, ttl) {
    const key = this._key(task.id);
    const value = JSON.stringify(task);

    if (ttl) {
      await BlzRedis.redisSetex(this._connection, key, ttl, value);
    } else {
      await BlzRedis.redisSet(this._connection, key, value);
    }
  }
}

module.exports = TaskRepository;