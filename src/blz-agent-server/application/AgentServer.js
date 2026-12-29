// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzTemplate = require('@beesionllc/commons').BlzTemplate;
const IAgentServer = require('../../blz-ai-gateway/application/ports/IAgentServer');
const CallerCredentials = require('../../blz-ai-gateway/application/helper/CallerCredentials.js');
const log = require('../../blz-ai-gateway/application/helper/Log.js').get('AgentServer');
const CALLER_AUTH_KEY = CallerCredentials.ENVELOPE_KEY;

// Appended to every agent's system prompt, regardless of skill or whether the
// current message actually carries an attachment — every skill's OUTPUT FORMAT
// mandates a specific machine-readable shape (JSON, or in some skills raw
// Markdown), and an attached image/document must never leak a description of
// itself into that output. Kept generic and skill-agnostic here so each agent
// YAML only has to document HOW to interpret its own attachments (e.g.
// arquitectoAgent's generateArchitecture skill reading a diagram image into
// systems/references), not repeat this discipline rule.
const ATTACHMENTS_RULE =
  'If the message includes an attached image or document, read it silently as ' +
  'additional input for the task — never describe, summarize, or narrate its ' +
  'content anywhere in your response. Your response must still conform exactly ' +
  'to OUTPUT FORMAT above, with or without an attachment.';

/**
 * AgentServer — Case A implementation of IAgentServer.
 *
 * Provides a full orchestration loop: resolves MCP tools and A2A sub-agents
 * from the agent config, builds the system prompt, and delegates execution
 * to AgentExecution which runs the LLM → tool_use → tool_result cycle.
 *
 * External task states visible to callers:
 *   submitted → working → completed | failed | input-required
 *
 * The tool-required state is handled internally by AgentExecution
 * and never surfaces to callers.
 *
 * Message history passed to AgentExecution follows OpenAI format:
 *   { role: 'system',    content: string }
 *   { role: 'user',      content: string | Array, metadata?: object }
 *   { role: 'assistant', content: string | null, tool_calls?: [...] }
 *   { role: 'tool',      tool_call_id: string, content: string }
 */
module.exports = class AgentServer extends IAgentServer {

  /**
   * @param {object} opts
   * @param {object} opts.agentRepository - Persists and queries agent config documents (MongoDB).
   * @param {object} opts.executionService - Provides execution utilities for agent implementations.
   * @param {object} opts.agentExecution  - Runs the LLM orchestration loop and manages task state.
   * @param {object} [opts.authenticationService] - Gates every HTTP/HttpSse/WebSocket transport
   *   route (AgentServerHttpAdapter et al. delegate to `this.authenticate()`). Omit for open access.
   * @param {object} [opts.registry] - Agent registry this server publishes its Agent Cards to
   *   (A2A "curated registry" discovery: the A2A server publishes, the registry keeps the cards).
   *   `{ publish({ agents?, removed?, replace? }) }` — see GatewayRegistryPublisher. Omit to
   *   publish nowhere (the registry then only learns agents through explicit registration).
   */
  constructor({ agentRepository, executionService, agentExecution, authenticationService = null, registry = null }) {
    super();
    this._agentRepository = agentRepository;
    this._executionService = executionService;
    this._agentExecution = agentExecution;
    this._authenticationService = authenticationService;
    this._registry = registry;
  }

  /**
   * Delegates authentication to the configured AuthenticationService.
   * Transport adapters call this before dispatching any request.
   * Returns { valid: true } (open access) if none is configured.
   *
   * @param {object} headers - Raw HTTP headers from the incoming request.
   * @returns {Promise<{ valid: boolean, principal?: object, reason?: string }>}
   */
  async authenticate(headers) {
    if (!this._authenticationService) return { valid: true };
    return this._authenticationService.authenticate(headers);
  }

  /**
   * Enables persistent storage for agent configs and task state.
   *
   * @param {object} opts
   * @param {object} opts.mongoDbConnection - Active MongoDB connection (agent configs).
   * @param {object} opts.redisConnection   - Active Redis connection (task state, message history).
   */
  setPersistConnections({ mongoDbConnection, redisConnection }) {
    this._agentRepository.Connection = mongoDbConnection;
    this._agentExecution.setPersistConnections({ redisConnection });
  }

  /**
   * Returns an agent config document by name.
   *
   * @param {string} name - Agent name.
   * @returns {Promise<object|null>}
   */
  getAgent(name) { return this._agentRepository.get(name); }

  /**
   * Distinct union of a field (e.g. "tools", "delegatedSkills") across every
   * skill — the skill-level declaration is the single source of truth, so
   * an agent-root list never needs to be kept in sync by hand.
   *
   * @param {object[]} skills
   * @param {string} field
   * @returns {string[]}
   */
  _collectSkillsField(skills, field) {
    return [...new Set((skills || []).flatMap(s => s[field] || []))];
  }

  /**
   * Persists an agent config document.
   * Creates or replaces the document for the given agent name, then publishes
   * its Agent Card to the registry (see `opts.registry`).
   *
   * @param {object} config - Agent config document.
   * @returns {Promise<void>}
   */
  async saveAgent(config) {
    const result = await this._agentRepository.save(config);
    if (config?.name) await this._publish({ agents: [config.name] });
    return result;
  }

  /**
   * Deletes an agent config document by name, then withdraws its card from
   * the registry (see `opts.registry`).
   *
   * @param {string} name - Agent name to delete.
   * @returns {Promise<void>}
   */
  async deleteAgent(name) {
    const result = await this._agentRepository.delete(name);
    await this._publish({ removed: [name] });
    return result;
  }

  /**
   * Offset-based search over agent config documents.
   *
   * @param {object}   [query]
   * @param {string}   [query.name]        - Partial, case-insensitive match on agent name.
   * @param {string}   [query.description] - Partial, case-insensitive match on description.
   * @param {number}   [query.limit=20]
   * @param {number}   [query.offset=0]
   * @param {'simple'} [query.view]        - 'simple' returns only name and description.
   * @returns {Promise<{ items: object[], total: number, limit: number, offset: number }>}
   */
  searchAgents(query) { return this._agentRepository.search(query); }


  // ─── IAgentServer interface ────────────────────────────────────────────────

  /**
   * Returns the AgentCard for a registered agent.
   * The card is built from the persisted agent config and follows the A2A protocol shape.
   *
   * @param {string} agentName - Agent name.
   * @returns {Promise<object>} AgentCard.
   * @throws {Error} If the agent config is not found.
   */
  async getCard(agentName) {
    const config = await this._agentRepository.get(agentName);
    if (!config) throw new Error(`Config not found for agent "${agentName}"`);
    return this._toCard(config);
  }

  /**
   * The Agent Cards of every agent this server hosts, a page at a time.
   *
   * A2A defines one card per agent (`/{agent}/.well-known/agent-card.json`) and no
   * operation to enumerate them; this is what an agent registry reads to keep its
   * catalog of this server complete (`POST /a2a/connections/{name}/refresh` on the
   * gateway) and what `publishAll()` publishes.
   *
   * @param {object} [opts]
   * @param {number} [opts.limit=100]  - Page size (1–500).
   * @param {number} [opts.offset=0]
   * @returns {Promise<{ items: object[], total: number, limit: number, offset: number }>}
   */
  async listCards({ limit = 100, offset = 0 } = {}) {
    const size = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);
    const from = Math.max(parseInt(offset, 10) || 0, 0);
    const page = await this._agentRepository.search({ limit: size, offset: from });
    return { items: (page.items || []).filter(c => c?.name).map(c => this._toCard(c)), total: page.total ?? 0, limit: size, offset: from };
  }

  /**
   * Publishes the complete catalog of this server to the registry
   * (`replace: true` — the registry drops the cards of agents no longer here).
   * Called once the transports are up (AgentServerBuilder).
   *
   * @returns {Promise<object|null>} The registry's answer, or null without a registry.
   */
  async publishAll() {
    if (!this._registry) return null;
    const agents = [];
    for (let offset = 0; ; offset += 500) {
      const page = await this.listCards({ limit: 500, offset });
      agents.push(...page.items.map(c => c.name));
      if (page.items.length < 500 || agents.length >= page.total) break;
    }
    return this._registry.publish({ agents, replace: true });
  }

  /**
   * Best-effort publication: a registry that is down must not fail the agent
   * change itself (the next publishAll() or a registry refresh catches up).
   * @private
   */
  async _publish(update) {
    if (!this._registry) return;
    try {
      await this._registry.publish(update);
    } catch (err) {
      log.warn(`could not publish to the agent registry: ${err.message}`);
    }
  }

  /**
   * Agent config document → A2A Agent Card.
   * @private
   */
  _toCard(config) {
    return {
      name: config.name,
      description: config.description,
      version: config.version || '1.0.0',
      url: config.url || '',
      provider: config.provider || { organization: '', url: '' },
      authentication: config.authentication || { schemes: ['none'] },
      capabilities: {
        streaming: config.capabilities?.streaming || false,
        pushNotifications: config.capabilities?.pushNotifications || false,
        stateTransitionHistory: config.capabilities?.stateTransitionHistory || false
      },
      defaultInputModes: config.defaultInputModes || ['text'],
      defaultOutputModes: config.defaultOutputModes || ['text'],
      skills: (config.skills || []).map(skill => ({
        id: skill.id,
        name: skill.name || skill.id,
        description: skill.description || '',
        inputModes: skill.inputModes || config.defaultInputModes || ['text'],
        outputModes: skill.outputModes || config.defaultOutputModes || ['text'],
        examples: skill.examples || []
      })),
      tools: this._collectSkillsField(config.skills, 'tools'),
      delegatedSkills: this._collectSkillsField(config.skills, 'delegatedSkills')
    };
  }

  /**
   * Returns the welcome message for an agent skill,
   * with template variables resolved from the provided data.
   *
   * @param {string} agent      - Agent name.
   * @param {string} skill      - Skill ID.
   * @param {object} [data={}]  - Variables to inject into the welcome template.
   * @returns {Promise<string>} Rendered welcome message.
   * @throws {Error} If the agent config is not found.
   */
  async welcome(agent, skill, data = {}) {
    const agentConfig = await this._agentRepository.get(agent);
    if (!agentConfig) throw new Error(`Config not found for agent "${agent}"`);
    return BlzTemplate.render(agentConfig.welcomeMessage, data);
  }

  // ─── Task lifecycle ────────────────────────────────────────────────────────

  /**
   * Creates and immediately starts a new task for an agent.
   *
   * Flow:
   *   1. Load agent config and resolve the target skill.
   *   2. Build MCP and A2A tool lists filtered by the caller's role.
   *   3. Render the system prompt from the agent identity, skills, and operating rules.
   *   4. Normalize the A2A message into an OpenAI-format user message.
   *   5. Persist the task document (submitted state).
   *   6. Fire-and-forget AgentExecution.run() — errors are handled internally.
   *
   * Required metadata fields in payload.message.metadata:
   *   agent          — agent name for routing
   *   roles          — caller roles for authorization, e.g. ['admin', 'reader']
   *   skill          — (optional) skill ID to scope tools and operating rules
   *   username       — (optional) caller username for LLM attribution
   *
   * @param {object} payload          - A2A TaskSendParams { id?, message }
   * @param {object} payload.message
   * @param {object} payload.message.metadata
   * @param {string}   payload.message.metadata.agent    - Required.
   * @param {string[]} payload.message.metadata.roles    - Required. Caller roles.
   * @param {string} [payload.message.metadata.skill]
   * @returns {Promise<object>} Task (state: submitted).
   * @throws {Error} If agent or roles metadata is missing, or agent config is not found.
   */
  async sendTask(payload) {
    // End user's bearer forwarded by the gateway (connection with
    // propagateAuth) — pulled out of the payload before anything else so it is
    // never persisted with the task; kept in memory by AgentExecution only.
    const { callerBearer, payload: cleanPayload } = this._extractCallerAuth(payload);
    payload = cleanPayload;
    const { id, message } = payload || {};

    const agent          = message?.metadata?.agent;
    const skill          = message?.metadata?.skill;
    const roles          = message?.metadata?.roles;

    if (!agent) throw new Error('Message metadata must include "agent" to determine task routing');
    if (!roles?.length) throw new Error('Message metadata must include "roles" to determine tool permissions');

    // toolTransformation: the version the gateway pinned when the task started (null = none) —
    // the tool list and every call of this task use it.
    const metadata = {
      roles, username: message?.metadata?.username,
      ...(message?.metadata?.toolTransformation !== undefined ? { toolTransformation: message.metadata.toolTransformation } : {})
    };

    const agentConfig = await this._agentRepository.get(agent);
    if (!agentConfig) throw new Error(`Config not found for agent "${agent}"`);

    const { identity, outputFormat } = agentConfig;

    // ── Tool resolution ───────────────────────────────────────────────────────
    const currentSkill = skill ? agentConfig.skills?.find(s => s.id === skill) : null;

    // Skill-level llm is optional and partial — only the fields it defines
    // override the agent-root llm; anything omitted falls back to the root value.
    const llm = currentSkill?.llm ? { ...agentConfig.llm, ...currentSkill.llm } : agentConfig.llm;
    const skills = skill ? agentConfig.skills.filter(s => s.id === skill) : agentConfig.skills || [];
    const toolNames = currentSkill ? (currentSkill.tools || []) : this._collectSkillsField(agentConfig.skills, 'tools');
    const delegatedSkills = currentSkill ? (currentSkill.delegatedSkills || []) : this._collectSkillsField(agentConfig.skills, 'delegatedSkills');
    // Build the tool list using the task's origin roles (metadata), not this
    // AgentServer connection's own service identity.
    const mcpTools = await this._executionService.buildMcpTools(toolNames || [], 'mcp__', metadata);
    const a2aTools = await this._executionService.buildA2aTools(delegatedSkills || [], 'a2a__', metadata);
    const allTools = [...mcpTools, ...a2aTools];

    // ── System prompt ─────────────────────────────────────────────────────────
    const data = (message?.parts || [])
      .filter(p => p.type === 'data')
      .map(p => p.data)
      .reduce((acc, curr) => ({ ...acc, ...curr }), {});

    const operatingRules = skill
      ? (agentConfig.operatingRules || '') + '\n' + (currentSkill?.additionalOperatingRules || '')
      : agentConfig.operatingRules || '';

    const systemPromptTemplate = [
      `# ROLE\n${identity}`,
      `# CAPABILITIES (SKILLS)\n${this._executionService.formatSkills(skills)}`,
      `# OPERATING RULES\n${operatingRules}`,
      `# OUTPUT FORMAT\n${outputFormat}`,
      `# ATTACHMENTS\n${ATTACHMENTS_RULE}`
    ].join('\n');

    const systemPrompt = BlzTemplate.render(systemPromptTemplate, data);

    // ── Normalize A2A message → OpenAI user message ───────────────────────────
    const userMessage = this._executionService.normalizeMessage(message);

    // ── Build initial messages[] — [system, user] ─────────────────────────────
    // AgentExecution will append assistant and tool result turns during execution.
    const messages = [
      { role: 'system', content: systemPrompt },
      userMessage
    ];

    const taskDoc = {
      id,
      agentName:      agent,
      skill,
      metadata: message.metadata,
      data,
      messages,
      llm,
      tools:          allTools,
      maxTurns:       currentSkill?.maxTurns || agentConfig.maxTurns || 10
    };

    const savedTask = await this._agentExecution.saveTask(taskDoc);

    // Merge saved task with original doc to ensure messages[] is never lost
    // if the repository does not persist or return all fields.
    const task = { ...savedTask, messages };

    if (callerBearer) this._agentExecution.setCallerBearer(task.id, callerBearer);

    // Fire-and-forget — errors are handled inside AgentExecution.run().
    this._agentExecution.run(task.id);

    return savedTask;
  }

  /**
   * Returns the current state of a task.
   *
   * @param {string} taskId - Task ID.
   * @returns {Promise<object>} Task.
   * @throws {Error} If the task is not found.
   */
  async getTask(taskId) {
    const task = await this._agentExecution.getTask(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found`);
    return task;
  }

  /**
   * Cancels a task if it has not yet reached a terminal state.
   *
   * @param {string} taskId - Task ID.
   * @returns {Promise<object>} Task with state 'cancelled'.
   * @throws {Error} If the task is not found or is already in a terminal state.
   */
  async cancelTask(taskId) {
    const task = await this._agentExecution.getTask(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found`);
    const terminal = ['completed', 'failed', 'cancelled'];
    if (terminal.includes(task.status?.state)) {
      throw new Error(`Task already in state "${task.status.state}"`);
    }
    return this._agentExecution.markCancelled(taskId);
  }

  /**
   * Force-fails a task if it has not yet reached a terminal state.
   *
   * @param {string} taskId
   * @param {string} errorMessage
   * @returns {Promise<object>} Task with state 'failed'.
   * @throws {Error} If the task is not found or already in a terminal state.
   */
  async failTask(taskId, errorMessage) {
    const task = await this._agentExecution.getTask(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found`);
    const terminal = ['completed', 'failed', 'cancelled'];
    if (terminal.includes(task.status?.state)) {
      throw new Error(`Task already in state "${task.status.state}"`);
    }
    return this._agentExecution.markFailed(taskId, errorMessage);
  }

  /**
   * Deletes a task record.
   *
   * @param {string} taskId
   * @returns {Promise<void>}
   * @throws {Error} If the task is not found.
   */
  async deleteTask(taskId) {
    const task = await this._agentExecution.getTask(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found`);
    return this._agentExecution.deleteTask(taskId);
  }

  /**
   * Resumes a paused (input-required) task by appending a user reply and
   * restarting the orchestration loop.
   *
   * @param {string} taskId  - Task ID to resume.
   * @param {object} payload - { message: A2AMessage } — must contain at least one text part.
   * @returns {Promise<object>} Current task state (working).
   * @throws {Error} If the task is not found, not in input-required state, or message is invalid.
   */
  async replyTask(taskId, payload) {
    const { callerBearer, payload: cleanPayload } = this._extractCallerAuth(payload);
    payload = cleanPayload;
    const task = await this._agentExecution.getTask(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found`);

    const state = task.status?.state;
    if (state !== 'input-required') {
      throw new Error(`Task "${taskId}" is not waiting for input (state: ${state})`);
    }

    const { message } = payload || {};
    if (!message) throw new Error('"message" is required to resume a task');

    const replyText = (message?.parts || [])
      .filter(p => p.type === 'text')
      .map(p => p.text)
      .join('\n');
    if (!replyText) throw new Error('message must contain at least one text part');

    // Append user reply to existing message history and PERSIST it — run()
    // re-reads messages from storage on every turn (see updateMessages()'s own
    // doc for the same caveat on the context-window pruning path), so an
    // in-memory-only splice here would be silently discarded and the resumed
    // turn would run off the stale pre-reply history.
    const messages = [...(task.messages || []), { role: 'user', content: replyText }];
    await this._agentExecution.updateMessages(taskId, messages);

    // Flip the status away from 'input-required' BEFORE firing the loop
    // (awaited) so the snapshot returned below — and any poll that lands
    // before run()'s own first markWorking() — can never race and echo back
    // the stale pre-resume 'input-required' record.
    await this._agentExecution.markWorking(taskId, 0);

    // The reply may come with a fresher token than the one the task started
    // with (or the original may have been dropped by a restart) — refresh it.
    if (callerBearer) this._agentExecution.setCallerBearer(taskId, callerBearer);

    // Fire-and-forget — errors are handled inside AgentExecution.run(). Pass
    // the taskId (run()'s actual parameter), not a task object — run() reads
    // the task fresh from the repository itself.
    this._agentExecution.run(taskId);

    return this._agentExecution.getTask(taskId);
  }

  // ─── Trace ─────────────────────────────────────────────────────────────────
  // AgentServer keeps no local trace store — it's a thin client, so trace
  // reads/deletes are relayed to the connected AiGateway via executionService
  // (GatewayClient in production, an in-process AiExecutionService in labs).

  async getTrace(taskId) {
    return this._executionService.a2aGetTrace(taskId);
  }

  async deleteTrace(taskId) {
    return this._executionService.a2aDeleteTrace(taskId);
  }

  /**
   * Splits the reserved `__callerAuth` envelope (see the gateway's
   * CallerCredentials / AgentGateway._withCallerAuth) off an incoming payload.
   *
   * @param {object} payload
   * @returns {{ callerBearer: string|null, payload: object }}
   * @private
   */
  _extractCallerAuth(payload) {
    if (!payload || typeof payload !== 'object' || !(CALLER_AUTH_KEY in payload)) {
      return { callerBearer: null, payload };
    }
    const { [CALLER_AUTH_KEY]: envelope, ...rest } = payload;
    const bearer = typeof envelope?.bearer === 'string' && envelope.bearer ? envelope.bearer : null;
    return { callerBearer: bearer, payload: rest };
  }
};