// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { PREAUTHORIZED } = require('./security/AccessPolicy.js');
const ForbiddenError = require('../helper/ForbiddenError.js');
const CallerCredentials = require('../helper/CallerCredentials.js');
const GatewayError = require('../helper/GatewayError.js');

// Page size used to read an agent server's catalog (AgentServer.listCards caps at 500).
const CATALOG_PAGE = 200;
// Card reads/writes in flight at once while applying a catalog (a refresh of
// dozens of agents against a remote store would otherwise take one round trip each).
const CATALOG_CONCURRENCY = 8;

/** Runs fn over items with at most `limit` calls in flight. */
async function mapLimit(items, limit, fn) {
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Trimmed, non-empty agent names from a list (anything else is ignored). */
const asNames = (list) => (Array.isArray(list) ? list : []).filter(n => typeof n === 'string' && n.trim()).map(n => n.trim());

/**
 * AgentGateway — facade over A2A agent connections and the agent repository.
 *
 * Responsibilities:
 *   - Adapter and connection lifecycle (via ConnectionService)
 *   - Agent registration: fetches AgentCard from the server, applies overrides,
 *     attaches connection metadata, and persists in AgentRepository
 *   - Discovery: card listing, skill search, welcome messages
 *   - Task lifecycle: send, get, cancel, reply, fail
 *   - Admin search over cards and skills
 *
 * Authorization is enforced upstream by AgentOrchestrator — AgentGateway
 * does not check roles or permissions directly.
 */
module.exports = class AgentGateway {

  /**
   * @param {object} connectionService - Manages adapter factories and connection clients.
   * @param {object} agentRepository           - Persists and queries AgentCard documents.
   * @param {object} [authenticationService]  - AuthenticationService instance for Auth A validation.
   *                                            Null = open access (no authentication required).
   */
  constructor(connectionService, agentRepository, authenticationService = null) {
    this._connectionService     = connectionService;
    this._agentRepository       = agentRepository;
    this._authenticationService = authenticationService;
  }

  /**
   * Enables persistent storage for connections and agents via MongoDB.
   *
   * @param {object} opts
   * @param {object} opts.mongoDbConnection - Active MongoDB connection instance.
   */
  setPersistConnections({ mongoDbConnection }) {
    this._connectionService.setPersistConnections({ mongoDbConnection });
    this._agentRepository.Connection = mongoDbConnection;
  }

  // ─── Adapter registry ──────────────────────────────────────────────────────

  /**
   * Registers a named adapter factory.
   * The factory receives the full connection config and returns a client instance.
   *
   * @param {string}   name    - Adapter identifier. e.g. 'http', 'stdio'
   * @param {Function} factory - (config) => clientInstance
   * @returns {this}
   */
  addTransport(name, factory) {
    this._connectionService.addTransport(name, factory);
    return this;
  }

  /**
   * Removes a registered transport by name.
   *
   * @param {string} name - Transport identifier to remove.
   * @returns {this}
   */
  removeTransport(name) {
    this._connectionService.removeTransport(name);
    return this;
  }

  /**
   * Returns the names of all registered transports.
   *
   * @returns {string[]}
   */
  listTransportNames(metadata = {}) {
    return this._connectionService.listTransportNames(metadata);
  }

  // ─── Connection management ─────────────────────────────────────────────────

  /**
   * Adds a new connection to the registry.
   *
   * @param {object} connection - Connection config object.
   * @returns {Promise<{ connection: string }>}
   */
  async addConnection(connection, metadata = {}) {
    await this._connectionService.addConnection(connection);
    return { connection: connection.name };
  }

  /**
   * Returns a connection config by name.
   *
   * @param {string} name - Connection name.
   * @returns {Promise<object|null>}
   */
  async getConnection(name, metadata = {}) {
    return this._connectionService.getConnection(name, metadata);
  }

  async searchConnections(opts = {}, metadata = {}) {
    return this._connectionService.searchConnections(opts, metadata);
  }

  /**
   * Adds multiple connections to the registry in bulk.
   * Individual failures are logged but do not stop the remaining registrations.
   *
   * @param {object[]} [connections=[]] - Array of connection config objects.
   * @returns {Promise<this>}
   */
  async addConnections(connections = [], metadata = {}) {
    await this._connectionService.addConnections(connections);
    return this;
  }

  /**
   * Updates an existing connection config in the registry.
   * Only provided fields are overwritten — other fields are preserved.
   *
   * @param {object} connection - Connection config object with updated values.
   * @returns {Promise<{ connection: string }>}
   */
  async updateConnection(connection, metadata = {}) {
    await this._connectionService.updateConnection(connection);
    return { connection: connection.name };
  }

  /**
   * Removes a connection from the repository and client cache.
   *
   * @param {string} name - Connection name to remove.
   * @returns {Promise<{ connection: string }>}
   */
  async removeConnection(name, metadata = {}) {
    await this._connectionService.removeConnection(name);
    return { connection: name };
  }

  // ─── Connection introspection ──────────────────────────────────────────────

  /**
   * Returns the names of all registered connections.
   *
   * @returns {Promise<string[]>}
   */
  async listConnectionNames(metadata = {}) {
    return this._connectionService.listConnectionNames(metadata);
  }

  /**
   * Returns true if a connection with the given name exists.
   *
   * @param {string} name - Connection name.
   * @returns {Promise<boolean>}
   */
  async hasConnection(name, metadata = {}) {
    return this._connectionService.hasConnection(name, metadata);
  }

  /**
   * Returns the client instance for a connection, creating and connecting it if needed.
   *
   * @param {string} name - Connection name.
   * @returns {Promise<object>} Client instance.
   */
  async client(name, metadata = {}) {
    return this._connectionService.getClient(name, metadata);
  }

  // ─── Agent management ───────────────────────────────────────────────────────



  /**
   * Registers an agent by fetching its AgentCard from the server,
   * applying any overrides, attaching connection metadata, and persisting
   * it in the repository.
   *
   * @param {string}   connectionName               - Connection name where the agent lives.
   * @param {object}   config
   * @param {string}   config.name                    - Agent name as known by the server.
   * @param {object}   [config.overrides]             - Partial overrides to apply to the card.
   * @param {string}   [config.overrides.description] - Replaces the agent description.
   * @param {object[]} [config.overrides.skills]      - Per-skill overrides: [{ id, name, description, domain }]
   * @param {object}   [config.pipeline]                - Agent pipeline/runtime config stored in metadata.
   * @returns {Promise<void>}
   */
  async register(connectionName, { name, overrides, pipeline }, metadata = {}) {
    const client = await this._connectionService.getClient(connectionName);
    const originalCard = await client.getCard(name);
    const connection = await this._connectionService.getConnection(connectionName);
    await this._storeCard(connectionName, connection, originalCard, { overrides, pipeline });
  }

  /**
   * Removes an agent from the registry (its card), wherever it was registered from.
   * Tasks already running on its agent server are not touched.
   *
   * @param {string} name - Agent name.
   * @returns {Promise<{ name: string, removed: boolean }>}
   */
  async unregister(name, metadata = {}) {
    const card = await this._agentRepository.get(name);
    if (!card) return { name, removed: false };
    await this._agentRepository.remove(name);
    return { name, removed: true };
  }

  /**
   * Re-reads the whole catalog of a connection's agent server and makes the
   * registry match it: every agent it hosts is (re-)registered with its current
   * Agent Card, and the cards of agents it no longer hosts are removed.
   * Overrides and pipeline set when an agent was registered are kept.
   *
   * @param {string} connectionName
   * @returns {Promise<{ connection: string, registered: string[], removed: string[], failed: object[] }>}
   * @throws {GatewayError} 404 unknown connection, 501 agent server without a catalog (older than listCards).
   */
  async refreshConnection(connectionName, metadata = {}) {
    const connection = await this._requireConnection(connectionName);
    const client = await this._connectionService.getClient(connectionName);
    if (typeof client.listCards !== 'function') throw this._noCatalog(connectionName);
    // What the registry already has for this connection, read while the catalog is fetched.
    const registered = this._cardsOf(connectionName);
    registered.catch(() => {});
    const cards = [];
    try {
      for (let offset = 0; ; offset += CATALOG_PAGE) {
        const page = await client.listCards({ limit: CATALOG_PAGE, offset });
        const items = page?.items ?? [];
        cards.push(...items);
        if (items.length < CATALOG_PAGE || cards.length >= (page?.total ?? 0)) break;
      }
    } catch (err) {
      if (this._isUnknownOperation(err)) throw this._noCatalog(connectionName);
      throw err;
    }
    return this._applyCatalog(connectionName, connection, { cards, replace: true, registered: await registered });
  }

  /**
   * Publication from an agent server — the A2A "curated registry" model: the
   * A2A server publishes its Agent Cards, the registry keeps them. Only the
   * agent server of the connection may publish for it (its authenticated
   * username is the connection name, as for every agentServers entry), and
   * the registry never trusts a pushed card: each published agent's card is
   * fetched from the connection itself.
   *
   * @param {string}   connectionName
   * @param {object}   update
   * @param {string[]} [update.agents=[]]   - Agents created or changed on the server.
   * @param {string[]} [update.removed=[]]  - Agents deleted from the server.
   * @param {boolean}  [update.replace=false] - `agents` is the complete catalog: drop the rest.
   * @returns {Promise<{ connection: string, registered: string[], removed: string[], failed: object[] }>}
   * @throws {ForbiddenError} 403 the caller is not that connection's agent server.
   */
  async publishAgents(connectionName, { agents = [], removed = [], replace = false } = {}, metadata = {}) {
    const caller = metadata?.origin?.username ?? null;
    if (!connectionName || caller !== connectionName) {
      throw new ForbiddenError(`only the agent server of connection "${connectionName}" may publish its agents`, 'A2A_PUBLISH_FORBIDDEN');
    }
    const connection = await this._requireConnection(connectionName);
    const client = await this._connectionService.getClient(connectionName);
    const cards = [];
    const failed = [];
    await mapLimit([...new Set(asNames(agents))], CATALOG_CONCURRENCY, async (name) => {
      try {
        cards.push(await client.getCard(name));
      } catch (err) {
        failed.push({ name, error: err.message });
      }
    });
    const result = await this._applyCatalog(connectionName, connection, { cards, removed: asNames(removed), replace, keep: failed.map(f => f.name) });
    result.failed.push(...failed);
    return result;
  }

  /**
   * Stores the given cards of a connection and removes the ones it no longer
   * has. A card registered from another connection is never taken over (an
   * agent name belongs to the connection that registered it first; an explicit
   * register() is the only way to move it).
   * @private
   */
  async _applyCatalog(connectionName, connection, { cards = [], removed = [], replace = false, keep = [], registered = null }) {
    const result = { connection: connectionName, registered: [], removed: [], failed: [] };
    const present = new Set(keep);
    // One read of what this connection already has (its overrides/pipeline are kept);
    // a single get only for names it doesn't have yet, to spot another connection's agent.
    const mine = new Map((registered ?? await this._cardsOf(connectionName)).map(c => [c.name, c]));
    const ownerOf = (c) => c?.annotations?.connection ?? c?.metadata?.connection;

    const toStore = [];
    await mapLimit(cards.filter(c => c?.name), CATALOG_CONCURRENCY, async (card) => {
      present.add(card.name);
      try {
        const existing = mine.get(card.name) ?? await this._agentRepository.get(card.name);
        const owner = ownerOf(existing);
        if (existing && owner && owner !== connectionName) {
          result.failed.push({ name: card.name, error: `already registered from connection "${owner}"` });
          return;
        }
        toStore.push(this._buildCard(connectionName, connection, card, {
          overrides: existing?.metadata?.overrides,
          pipeline: existing?.metadata?.pipeline
        }));
      } catch (err) {
        result.failed.push({ name: card.name, error: err.message });
      }
    });
    // Every card in one bulk write when the store has it (MongoDB: one bulkWrite).
    if (toStore.length) {
      try {
        if (typeof this._agentRepository.saveMany === 'function') await this._agentRepository.saveMany(toStore);
        else await mapLimit(toStore, CATALOG_CONCURRENCY, (doc) => this._agentRepository.save(doc));
        result.registered.push(...toStore.map(d => d.name));
      } catch (err) {
        result.failed.push(...toStore.map(d => ({ name: d.name, error: err.message })));
      }
    }

    const gone = new Set(removed.filter(n => !present.has(n)));
    if (replace) for (const name of mine.keys()) if (!present.has(name)) gone.add(name);
    const toRemove = [];
    await mapLimit([...gone], CATALOG_CONCURRENCY, async (name) => {
      const existing = mine.get(name) ?? await this._agentRepository.get(name);
      if (existing && ownerOf(existing) === connectionName) toRemove.push(name);
    });
    if (toRemove.length) {
      if (typeof this._agentRepository.removeMany === 'function') await this._agentRepository.removeMany(toRemove);
      else await mapLimit(toRemove, CATALOG_CONCURRENCY, (name) => this._agentRepository.remove(name));
      result.removed.push(...toRemove);
    }

    // Concurrency makes completion order arbitrary: report sorted.
    result.registered.sort();
    result.removed.sort();
    result.failed.sort((a, b) => a.name.localeCompare(b.name));
    return result;
  }

  /**
   * Card as stored in the registry: the server's card with the registration's
   * overrides, the connection's domain and the registry annotations.
   * @private
   */
  async _storeCard(connectionName, connection, originalCard, opts = {}) {
    await this._agentRepository.save(this._buildCard(connectionName, connection, originalCard, opts));
  }

  /** @private The registry document for a server card (see _storeCard). */
  _buildCard(connectionName, connection, originalCard, { overrides, pipeline } = {}) {
    const connectionDomain = connection?.domain;

    const overrideCard = (!overrides || (Object.keys(overrides).length === 0)) ? { ...originalCard } : {
      ...originalCard,
      description: overrides.description || originalCard.description,
      skills: (originalCard.skills || []).map(skill => {
        const skillOverride = (overrides.skills || []).find(s => s.id === skill.id) || {};
        return {
          ...skill,
          name: skillOverride.name || skill.name,
          description: skillOverride.description || skill.description
        };
      }),
      registeredAt: new Date(),
      healthy: true,
      lastCheck: new Date()
    };

    // Domain (see TenantDomainResolver): each skill inherits the connection's
    // own domain unless overrides.skills[].domain says otherwise — applied
    // regardless of whether other overrides were given, so a bare register()
    // call still gets domain filtering once the connection declares one.
    overrideCard.skills = (overrideCard.skills || []).map(skill => {
      const skillOverride = (overrides?.skills || []).find(s => s.id === skill.id) || {};
      const domain = skillOverride.domain || skill.domain || connectionDomain;
      return domain ? { ...skill, domain } : skill;
    });

    // annotations — MongoDbDocumentRepository/MemoryDocumentRepository's
    // list()/search() both require annotations.enabled to return a document
    // at all; this was never set here, so listCards()/searchCards() returned
    // zero rows against a real Mongo/Memory-backed AgentRepository. Mirrors
    // the same convention McpGateway._register() already uses for tools/
    // resources/prompts.
    overrideCard.annotations = { connection: connectionName, enabled: true, deleted: false };
    if (connectionDomain) overrideCard.annotations.domain = connectionDomain;

    // overrides are kept so a refresh/publication (which re-reads the server's
    // card) re-applies them instead of silently dropping them.
    overrideCard.metadata = {
      connection: connectionName,
      pipeline: pipeline || {},
      overrides: overrides && Object.keys(overrides).length ? overrides : null,
      originalCard: JSON.parse(JSON.stringify(originalCard)),
      syncedAt: new Date()
    };
    return overrideCard;
  }

  /** @private Every card registered from a connection (all pages). */
  async _cardsOf(connectionName) {
    const out = [];
    let cursor = null;
    do {
      const page = await this._agentRepository.list({ connection: connectionName, cursor });
      out.push(...(page?.records ?? []));
      cursor = page?.nextCursor ?? null;
    } while (cursor);
    return out;
  }

  /** @private */
  async _requireConnection(connectionName) {
    const connection = connectionName ? await this._connectionService.getConnection(connectionName) : null;
    if (!connection) throw new GatewayError(404, 'A2A_CONNECTION_NOT_FOUND', `A2A connection "${connectionName}" not found`);
    return connection;
  }

  /** @private */
  _noCatalog(connectionName) {
    return new GatewayError(501, 'A2A_CATALOG_UNSUPPORTED',
      `the agent server of connection "${connectionName}" does not list its agents (agent-cards); update it, or register each agent by name`);
  }

  /** @private An agent server older than listCards: HTTP 404 on /agent-cards, or "Unknown A2A method" over RPC. */
  _isUnknownOperation(err) {
    return err?.status === 404 || /Unknown A2A method/i.test(err?.message ?? '');
  }

  // ─── Discovery ─────────────────────────────────────────────────────────────

  /**
   * Returns the AgentCard for a registered agent.
   *
   * @param {string} name - Agent name.
   * @returns {Promise<object>} AgentCard.
   * @throws {Error} If the agent is not registered.
   */
  async getCard(name, metadata = {}) {
    const card = await this._agentRepository.get(name);
    if (!card) {
      throw new Error(`[AgentGateway] Agent "${name}" not registered`);
    }
    return card;
  }

  /**
   * Lists agent cards with cursor-based pagination.
   *
   * @param {string} connectionName - Required. Exact match on connection name.
   * @param {object} [opts]
   * @param {string} [opts.cursor]  - Pagination cursor.
   * @param {number} [opts.limit]   - Max results per page.
   * @returns {Promise<{ cards: object[], nextCursor: string|null }>}
   * @throws {Error} If connectionName is missing or empty.
   */
  async listCards(connectionName, opts = {}, metadata = {}) {
    if (!connectionName || connectionName.trim() === '') {
      throw new Error('[AgentGateway] Connection name is required in listCards');
    }
    return this._agentRepository.list({ ...opts, connection: connectionName }, metadata);
  }

  /**
   * Returns the welcome message for a given agent skill,
   * with template variables resolved from the provided data.
   *
   * @param {string} name       - Agent name.
   * @param {string} skill      - Skill ID.
   * @param {object} [data={}]  - Variables to inject into the welcome template.
   * @returns {Promise<string>} Rendered welcome message.
   * @throws {Error} If the agent is not registered or has no connection info.
   */
  async welcome(name, skill, data = {}, metadata = {}) {
    const card = await this._agentRepository.get(name);
    if (!card) {
      throw new Error(`[AgentGateway] Agent "${name}" not registered`);
    }
    if (!card.metadata || !card.metadata.connection) {
      throw new Error(`[AgentGateway] Agent "${name}" has no connection info`);
    }
    const client = await this._connectionService.getClient(card.metadata.connection);
    return client.welcome(name, skill, data);
  }

  // ─── Task lifecycle ─────────────────────────────────────────────────────────

  /**
   * Authorization of agent skills (AccessPolicy). Set by AgentGatewayBuilder / AiGatewayBuilder.
   * `false` = explicitly no RBAC; never set = refused (fail closed).
   */
  setAccessPolicy(policy) {
    this._accessPolicy = policy;
  }

  async _requireSkillAccess(name, skill, metadata) {
    if (this._accessPolicy === false) return;
    if (!this._accessPolicy) throw new ForbiddenError(`[AgentGateway] no access policy configured: skill "${skill}" of agent "${name}" refused`, 'SKILL_FORBIDDEN');
    await this._accessPolicy.requireSkill(name, skill, metadata);
  }

  /**
   * Sends a message to an agent, creating or continuing a task.
   *
   * @param {string} name    - Agent name.
   * @param {object} payload - A2A TaskSendParams { id?, message }
   * @returns {Promise<object>} Task (state: submitted)
   */
  async sendTask(name, payload, metadata = {}, { authorized = null } = {}) {
    // Skill authorization in the core (AccessPolicy), like McpGateway.callTool.
    if (authorized !== PREAUTHORIZED) await this._requireSkillAccess(name, payload?.message?.metadata?.skill ?? '', metadata);
    const client = await this._getClientByAgent(name, metadata);
    return client.sendTask(await this._withCallerAuth(name, payload, metadata));
  }

  /**
   * Returns the current state of a task.
   *
   * @param {string} name   - Agent name.
   * @param {string} taskId - Task ID.
   * @returns {Promise<object>} Task.
   */
  async getTask(name, taskId, metadata = {}) {
    const client = await this._getClientByAgent(name, metadata);
    return client.getTask(taskId);
  }

  /**
   * Cancels a task if it has not yet reached a terminal state.
   *
   * @param {string} name   - Agent name.
   * @param {string} taskId - Task ID.
   * @returns {Promise<object>} Task with state 'canceled'.
   * @throws {Error} If the task is already in a terminal state.
   */
  async cancelTask(name, taskId, metadata = {}) {
    const client = await this._getClientByAgent(name, metadata);
    return client.cancelTask(taskId);
  }

  /**
   * Deletes a task record.
   *
   * @param {string} name   - Agent name.
   * @param {string} taskId - Task ID.
   * @returns {Promise<void>}
   */
  async deleteTask(name, taskId, metadata = {}) {
    const client = await this._getClientByAgent(name, metadata);
    return client.deleteTask(taskId);
  }

  /**
   * Resumes an input-required task by sending a user reply.
   *
   * @param {string} name    - Agent name.
   * @param {string} taskId  - Task ID to resume.
   * @param {object} payload - { message: A2AMessage }
   * @returns {Promise<object>} Updated Task.
   */
  async replyTask(name, taskId, payload, metadata = {}) {
    const client = await this._getClientByAgent(name, metadata);
    return client.replyTask(taskId, await this._withCallerAuth(name, payload, metadata));
  }

  /**
   * Marks a task as failed with the given error message.
   *
   * @param {string} name         - Agent name.
   * @param {string} taskId       - Task ID.
   * @param {string} errorMessage - Human-readable error description.
   * @returns {Promise<object>} Task with state 'failed'.
   */
  async failTask(name, taskId, errorMessage, metadata = {}) {
    const client = await this._getClientByAgent(name, metadata);
    return client.failTask(taskId, errorMessage);
  }

  // ─── Admin search ──────────────────────────────────────────────────────────

  /**
   * Offset-based search over agent cards for admin/UI use.
   *
   * @param {object}   [opts]
   * @param {string}   [opts.connection]  - Exact match on metadata.connection.
   * @param {string}   [opts.name]        - Partial, case-insensitive match on agent name.
   * @param {string}   [opts.description] - Partial, case-insensitive match on description.
   * @param {string}   [opts.skill]       - Partial, case-insensitive match on skills.id or skills.name.
   * @param {number}   [opts.limit=20]
   * @param {number}   [opts.offset=0]
   * @param {'simple'} [opts.view]        - 'simple' returns only name and description.
   * @returns {Promise<{ cards: object[], total: number, limit: number, offset: number }>}
   */
  async searchCards(opts = {}, metadata = {}) {
    return this._agentRepository.search(opts, metadata);
  }

  /**
   * Offset-based search over skills across all registered agents.
   *
   * @param {object}   [opts]
   * @param {string}   [opts.connection]      - Exact match on metadata.connection.
   * @param {string}   [opts.cardName]        - Partial, case-insensitive match on agent card name.
   * @param {string}   [opts.cardDescription] - Partial, case-insensitive match on agent card description.
   * @param {string}   [opts.id]              - Partial, case-insensitive match on skill id.
   * @param {string}   [opts.name]            - Partial, case-insensitive match on skill name.
   * @param {string}   [opts.description]     - Partial, case-insensitive match on skill description.
   * @param {number}   [opts.limit=20]
   * @param {number}   [opts.offset=0]
   * @param {'simple'} [opts.view]            - 'simple' returns only skill id, name and description.
   * @returns {Promise<{ skills: Array<{ agentName: string, skill: object }>, total: number, limit: number, offset: number }>}
   */
  async searchSkills(opts = {}, metadata = {}) {
    return this._agentRepository.searchSkills(opts, metadata);
  }

  // ─── Authentication ───────────────────────────────────────────────────────

  /**
   * Validates the incoming request headers against the configured AuthenticationService.
   * Called by transport adapters (AgentServerHttpAdapter, AgentServerHttpSseAdapter,
   * AgentServerWebSocketAdapter) before processing any request.
   *
   * Returns { valid: true, principal } on success, where principal contains
   * all JWT claims enriched with a normalized `roles` array:
   *   { sub, roles, email, name, exp, iss, ... }
   *
   * Returns { valid: false, reason } if authentication fails.
   * Returns { valid: true } with no principal if no AuthenticationService is
   * configured (open access).
   *
   * @param {object} headers - Raw HTTP headers from the incoming request.
   * @returns {Promise<{ valid: boolean, principal?: object, reason?: string }>}
   */
  async authenticate(headers) {
    if (!this._authenticationService) return { valid: true };
    return this._authenticationService.authenticate(headers);
  }

  // ─── Internal ──────────────────────────────────────────────────────────────

  /**
   * Resolves the client for an agent by looking up its card and connection.
   *
   * @param {string} name - Agent name.
   * @returns {Promise<object>} Client instance.
   * @throws {Error} If the agent is not registered or has no connection info.
   */
  /**
   * propagateAuth (opt-in per agent connection): adds the caller's bearer token
   * to the task payload under the reserved `__callerAuth` key, so the agent
   * server can forward it back on every MCP tool call / delegation it makes
   * through the gateway for this task (see AgentServer.sendTask). Outside the
   * message on purpose — `message.metadata` is persisted with the task, this
   * envelope is stripped and kept in memory only by the agent server.
   *
   * @param {string} name
   * @param {object} payload
   * @param {object} metadata
   * @returns {Promise<object>} payload, or a copy with the envelope
   * @private
   */
  async _withCallerAuth(name, payload, metadata) {
    const bearer = CallerCredentials.getBearer(metadata);
    if (!bearer || !payload || typeof payload !== 'object') return payload;
    const card = await this._agentRepository.get(name);
    const connection = card?.metadata?.connection
      ? await this._connectionService.getConnection(card.metadata.connection)
      : null;
    if (!connection?.propagateAuth) return payload;
    return { ...payload, [CallerCredentials.ENVELOPE_KEY]: { bearer } };
  }

  async _getClientByAgent(name, metadata = {}) {
    const card = await this._agentRepository.get(name);
    if (!card) {
      throw new Error(`[AgentGateway] Agent "${name}" not registered`);
    }
    if (!card.metadata || !card.metadata.connection) {
      throw new Error(`[AgentGateway] Agent "${name}" has no connection info`);
    }
    return this._connectionService.getClient(card.metadata.connection, metadata);
  }
};