// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const EventEmitter = require('events');
/**
 * IAgentServer — common interface for AgentServerBase and AgentServer.
 * Aligned with A2A Protocol Specification v1.0 (HTTP+JSON/REST binding).
 *
 * Spec reference: https://a2a-protocol.org/latest/specification/
 *
 * ─── Implementations ──────────────────────────────────────────────────────
 *
 *   AgentServerBase    Case B — single LLM call, no internal loop.
 *                      input-required is surfaced as a task state.
 *                      The caller is responsible for calling sendMessage
 *                      again with the user reply and the same contextId/taskId.
 *
 *   AgentServer        Case A — full internal loop.
 *                      Resolves tools (MCP) and sub-agents (A2A) internally.
 *                      The client only sees: submitted → working → completed.
 *
 * ─── Task states (A2A spec v1.0 TaskState) ────────────────────────────────
 *
 *   submitted        Task received and acknowledged.
 *   working          Task is actively being processed.
 *   completed        Task finished successfully. artifacts available.       [terminal]
 *   failed           Task finished with an error. status.message has details.[terminal]
 *   canceled         Task was explicitly canceled.                           [terminal]
 *   rejected         Agent declined to perform the task.                    [terminal]
 *   input-required   Agent needs user input to continue.                    [interrupted]
 *   auth-required    Agent needs authentication to continue.                [interrupted]
 *
 * ─── Multi-turn (A2A spec §3.4) ───────────────────────────────────────────
 *
 *   Multi-turn is handled by calling sendMessage again with the same
 *   contextId (and optionally taskId). There is no separate "reply" endpoint.
 *   The agent uses contextId to associate messages with an ongoing interaction.
 *
 * ─── Methods ──────────────────────────────────────────────────────────────
 *
 *   getCard(agentName)                  → AgentCard
 *   listCards({ limit, offset })        → { items: AgentCard[], total }  (registry feed, not A2A)
 *   sendMessage(payload)                → Task | Message
 *   getTask(taskId)                     → Task
 *   listTasks(params)                   → { tasks, nextPageToken }
 *   cancelTask(taskId)                  → Task
 */
module.exports = class IAgentServer extends EventEmitter {

  /**
   * Returns the A2A AgentCard for discovery.
   * GET /{agent}/.well-known/agent-card.json  (A2A 1.0; /agent.json kept as an alias)
   *
   * @param {string} agentName
   *
   * @returns {Promise<object>} AgentCard
   *   {
   *     name:                 string,                    - required
   *     description:          string,                    - required
   *     version:              string,                    - required
   *     supported_interfaces: [                          - required
   *       {
   *         url:              string,
   *         protocol_binding: 'HTTP+JSON' | 'JSONRPC' | 'GRPC',
   *         protocol_version: string                     - e.g. '1.0'
   *       }
   *     ],
   *     capabilities: {
   *       streaming:           boolean,
   *       push_notifications:  boolean,
   *       extended_agent_card: boolean
   *     },
   *     default_input_modes:  string[],                  - MIME types e.g. ['text/plain']
   *     default_output_modes: string[],
   *     skills: [
   *       {
   *         id:           string,                        - required
   *         name:         string,                        - required
   *         description:  string,                        - required
   *         tags:         string[],                      - required
   *         examples:     string[],
   *         input_modes:  string[],
   *         output_modes: string[]
   *       }
   *     ],
   *     provider: { organization: string, url: string }
   *   }
   *
   * @example
   *   const card = await server.getCard('accountBalance');
   *   // card.skills[0].id === 'get_account_balance'
   */
  async getCard(agentName) {
    throw new Error('IAgentServer.getCard() must be implemented');
  }

  /**
   * Agent Cards of every agent this server hosts, a page at a time.
   * GET /agent-cards?limit=&offset=   (RPC: agents.listCards)
   *
   * Not an A2A operation — A2A publishes one card per agent and leaves the
   * catalog to "curated registries" whose API it does not prescribe. A server
   * hosting several agents exposes this so a registry (the AiGateway) can read
   * its full catalog; the server also pushes changes to the registry itself.
   *
   * @param {object} [opts]
   * @param {number} [opts.limit=100]
   * @param {number} [opts.offset=0]
   * @returns {Promise<{ items: object[], total: number, limit: number, offset: number }>}
   */
  async listCards(opts = {}) {
    throw new Error('IAgentServer.listCards() must be implemented');
  }

  /**
   * Sends a message to the agent, creating or continuing a task.
   * POST /message:send
   *
   * This is the primary A2A operation. It covers both new tasks and multi-turn
   * continuations — set message.contextId + message.taskId to resume a paused task.
   *
   * @param {object} payload
   *   {
   *     message: {
   *       message_id:  string,                           - required, UUID generated by client
   *       role:        'user',                           - required
   *       parts: [
   *         { text: string, media_type: 'text/plain' },             - instruction
   *         { data: object, media_type: 'application/json' },       - context variables
   *         { url: string,  media_type: string, filename: string },  - file by URL
   *         { raw: string,  media_type: string, filename: string }   - file by base64
   *       ],
   *       context_id:  string,                           - optional, links to prior context
   *       task_id:     string,                           - optional, resume a specific task
   *       metadata:    object                            - optional, free-form key/value
   *     },
   *     configuration: {
   *       accepted_output_modes: string[],               - MIME types the client accepts
   *       history_length:        number,                 - max history messages to return
   *       return_immediately:    boolean                 - true = async (default: false)
   *     }
   *   }
   *
   * @returns {Promise<object>} Task
   *   {
   *     id:         string,
   *     context_id: string,
   *     status: {
   *       state:     'submitted' | 'working' | 'completed' | 'failed' |
   *                  'canceled' | 'rejected' | 'input-required' | 'auth-required',
   *       message:   Message | null,
   *       timestamp: string                              - ISO 8601
   *     },
   *     artifacts: [                                     - present when completed
   *       {
   *         artifact_id: string,
   *         name:        string,
   *         parts:       Part[]
   *       }
   *     ],
   *     history:  Message[],                             - conversation history
   *     metadata: object
   *   }
   *
   * @example
   *   // New task — simple instruction
   *   const task = await server.sendMessage({
   *     message: {
   *       message_id: crypto.randomUUID(),
   *       role: 'user',
   *       parts: [{ text: 'Get balance for debtor 343323' }],
   *       metadata: { skill: 'get_account_balance', username: 'john.doe' }
   *     }
   *   });
   *
   * @example
   *   // New task — with context variables injected into prompt templates
   *   const task = await server.sendMessage({
   *     message: {
   *       message_id: crypto.randomUUID(),
   *       role: 'user',
   *       parts: [
   *         { text: 'Analyze this customer',     media_type: 'text/plain' },
   *         { data: { customerId: '343323', environment: 'production' } }
   *       ],
   *       metadata: { skill: 'get_account_balance' }
   *     }
   *   });
   *
   * @example
   *   // New task — with document and CSV file
   *   const task = await server.sendMessage({
   *     message: {
   *       message_id: crypto.randomUUID(),
   *       role: 'user',
   *       parts: [
   *         { text: 'Analyze this document and spreadsheet' },
   *         { data: { customerId: '343323', region: 'EU' } },
   *         { raw: base64csv, media_type: 'text/csv',        filename: 'data.csv' },
   *         { raw: base64pdf, media_type: 'application/pdf', filename: 'report.pdf' }
   *       ],
   *       metadata: { skill: 'analyze_documents' }
   *     }
   *   });
   *
   * @example
   *   // Multi-turn — resume input-required with same contextId + taskId
   *   const resumed = await server.sendMessage({
   *     message: {
   *       message_id: crypto.randomUUID(),
   *       role:       'user',
   *       context_id: task.context_id,
   *       task_id:    task.id,
   *       parts: [{ text: 'Use fiscal year 2024' }]
   *     }
   *   });
   */
  async sendTask(payload) {
    throw new Error('IAgentServer.sendTask() must be implemented');
  }

  /**
   * Returns the current state of a task.
   * GET /tasks/{taskId}
   *
   * @param {string} taskId
   *
   * @returns {Promise<object>} Task  (same shape as sendTask return)
   *
   * @example
   *   // Poll until terminal state
   *   const terminal = ['completed', 'failed', 'canceled', 'rejected'];
   *   const interrupted = ['input-required', 'auth-required'];
   *   let task;
   *   do {
   *     await sleep(1000);
   *     task = await server.getTask(taskId);
   *   } while (!terminal.includes(task.status.state) && !interrupted.includes(task.status.state));
   *
   *   if (task.status.state === 'completed') {
   *     const result = task.artifacts[0].parts[0].text;
   *   }
   */
  async getTask(taskId) {
    throw new Error('IAgentServer.getTask() must be implemented');
  }

  /**
   * Lists tasks matching the given filter.
   * GET /tasks
   *
   * @param {object} [params]
   *   {
   *     context_id:     string,    - filter by context
   *     state:          string,    - filter by state e.g. 'working'
   *     page_size:      number,    - max results per page
   *     page_token:     string     - pagination cursor from previous response
   *   }
   *
   * @returns {Promise<object>}
   *   {
   *     tasks:           Task[],
   *     next_page_token: string | null
   *   }
   *
   * @example
   *   const { tasks } = await server.listTasks({ state: 'working' });
   */
  async listTasks(params = {}) {
    throw new Error('IAgentServer.listTasks() must be implemented');
  }

  /**
   * Cancels a task if it has not yet reached a terminal state.
   * POST /tasks/{taskId}:cancel
   *
   * Cancellable states: submitted, working, input-required, auth-required.
   * Terminal states (cannot cancel): completed, failed, canceled, rejected.
   *
   * @param {string} taskId
   *
   * @returns {Promise<object>} Task
   *   { id: string, status: { state: 'canceled', timestamp: string } }
   *
   * @throws {Error} if already in a terminal state
   * @throws {Error} if task not found
   *
   * @example
   *   const task = await server.cancelTask('abc-123');
   *   // task.status.state === 'canceled'
   */
  async cancelTask(taskId) {
    throw new Error('IAgentServer.cancelTask() must be implemented');
  }  
};