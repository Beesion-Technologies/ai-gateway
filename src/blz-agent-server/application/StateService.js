// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const jsonata = require('jsonata');

const DEFAULT_TTL = parseInt(process.env.STATE_TTL_SECONDS || '3600', 10);

/**
 * StateService
 *
 * Manages conversation state across LLM turns.
 * Persists via an injected IStateRepository (Redis or Mongo).
 *
 * Format types supported in addFormat:
 *
 *   1. Function:   (state) => string | object
 *   2. JSONata string: evaluated against the full state object
 *   3. Object { type: 'prompt', fields: '<JSONata>' }:
 *      - evaluates fields JSONata against state to get a flat object
 *      - renders the CONVERSATION_STATE: block from that object
 *      - null/undefined values are omitted automatically
 */
class StateService {

  constructor(repository) {
    if (!repository) throw new Error('StateService requires a repository');
    this._repository = repository;
    this._formats    = { default: this._defaultFormat.bind(this) };
  }

  // ─── Public ───────────────────────────────────────────────────────────────

  /**
   * Registers a named format for use in get().
   *
   * @param {string}                    name
   * @param {string|Function|object}    expression
   *
   * @example — JSONata string (evaluated against full state)
   * service.addFormat('simple', '"total: " & data.totalDebt');
   *
   * @example — Function
   * service.addFormat('debug', (state) => state.data);
   *
   * @example — Prompt object (JSONata fields → CONVERSATION_STATE block)
   * service.addFormat('collections', {
   *   type: 'prompt',
   *   fields: `{
   *     "debtorId":          data.debtorId ?? data.debts.debtorId,
   *     "customerAccountId": data.customerAccountId ?? data.debts.customerAccountId,
   *     "totalDebt":         data.totalDebt ?? data.debts.totalDebt
   *   }`
   * });
   */
  addFormat(name, expression) {
    this._formats[name] = expression;
  }

  /**
   * Appends/merges data into the conversation state.
   *
   * @param {string}      id
   * @param {object}      data      - Data to merge (tool response or initial context)
   * @param {string|null} toolName  - Tool that produced the data, or null for initial context
   * @param {object}      options
   * @param {string}      options.filter  - JSONata expression applied to data before storing
   * @param {number}      options.ttl     - TTL in seconds
   */
  async append(id, data, toolName = null, options = {}) {
    const { filter, ttl = DEFAULT_TTL } = options;

    const processed = filter ? await this._applyJsonata(data, filter) : data;

    const current = await this._load(id);

    if (toolName && !current.toolsCalled.includes(toolName)) {
      current.toolsCalled.push(toolName);
    }

    const updated = {
      ...current,
      data:      this._merge(current.data, processed),
      updatedAt: new Date().toISOString(),
    };

    await this._repository.set(id, updated, ttl);
    return updated;
  }

  /**
   * Returns the accumulated state for a conversation.
   *
   * @param {string} id
   * @param {object} options
   * @param {string|null} options.format  - Format name, inline JSONata, or null for raw object.
   *                                        Defaults to 'default' (LLM prompt block).
   * @param {string}      options.filter  - JSONata to select specific fields from data
   */
  async get(id, options = {}) {
    const { filter, format = 'default' } = options;

    const state = await this._load(id);

    if (!Object.keys(state.data).length && !state.toolsCalled.length) return null;

    let result = state;

    if (filter) {
      result = {
        ...state,
        data: await this._applyJsonata(state.data, filter),
      };
    }

    if (format === null) return result;

    const formatter = this._formats[format] ?? format;

    // type: 'prompt' — evaluate fields JSONata → render CONVERSATION_STATE block
    if (formatter?.type === 'prompt') {
      const fields = await this._applyJsonata(result, formatter.fields);
      return this._renderPromptBlock(result.toolsCalled, fields);
    }

    if (typeof formatter === 'function') return formatter(result);
    return this._applyJsonata(result, formatter);
  }

  /**
   * Deletes the state for a conversation.
   *
   * @param {string} id
   */
  async clear(id) {
    await this._repository.delete(id);
  }

  // ─── Internal ─────────────────────────────────────────────────────────────

  async _load(id) {
    const existing = await this._repository.get(id);
    return existing || { id, toolsCalled: [], data: {}, createdAt: new Date().toISOString() };
  }

  _merge(current, incoming) {
    if (Array.isArray(incoming) || typeof incoming !== 'object' || incoming === null) {
      return incoming;
    }
    return { ...current, ...incoming };
  }

  async _applyJsonata(data, expression) {
    try {
      const expr   = jsonata(expression);
      const result = await expr.evaluate(data);
      return result !== undefined ? result : data;
    } catch (err) {
      throw new Error(`JSONata error: ${err.message}`);
    }
  }

  /**
   * Renders a CONVERSATION_STATE: block from a flat fields object.
   * Skips null/undefined values automatically.
   */
  _renderPromptBlock(toolsCalled, fields) {
    const lines = ['CONVERSATION_STATE:'];

    if (toolsCalled?.length)
      lines.push(`- toolsCalled: [${toolsCalled.join(', ')}]`);

    for (const [key, value] of Object.entries(fields || {})) {
      if (value === null || value === undefined) continue;
      const display = typeof value === 'object' ? JSON.stringify(value) : value;
      lines.push(`- ${key}: ${display}`);
    }

    return lines.join('\n');
  }

  /**
   * Built-in default format — flat CONVERSATION_STATE block.
   */
  _defaultFormat(state) {
    const lines = ['CONVERSATION_STATE:'];

    if (state.toolsCalled?.length)
      lines.push(`- toolsCalled: [${state.toolsCalled.join(', ')}]`);

    for (const [key, value] of Object.entries(state.data || {})) {
      const display = typeof value === 'object' ? JSON.stringify(value) : value;
      lines.push(`- ${key}: ${display}`);
    }

    return lines.join('\n');
  }
}

module.exports = StateService;