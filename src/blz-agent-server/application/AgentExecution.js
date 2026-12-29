// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const CallerCredentials = require('../../blz-ai-gateway/application/helper/CallerCredentials.js');

// Fallback lifetime of a forwarded caller bearer whose expiry can't be read
// from it (not a JWT, or no `exp`) — bounds how long an abandoned
// input-required task keeps a token in memory.
const CALLER_BEARER_DEFAULT_TTL_MS = 60 * 60 * 1000;

// Upstream HTTP statuses (from an MCP tool call or a delegated sub-task, see
// the gateway's UpstreamError) that stop the task right away instead of being
// handed to the LLM as a tool error: the task fails with `status.error` so its
// consumer sees the same status and can act — on a 401, refresh its token and
// call again. Every other upstream error (404, 409, 500…) still goes to the
// LLM as before. Comma-separated, BEE_AI_ABORT_ON_UPSTREAM_STATUS.
const ABORT_ON_UPSTREAM_STATUS = new Set(
  String(process.env.BEE_AI_ABORT_ON_UPSTREAM_STATUS ?? '401')
    .split(',').map(v => parseInt(v.trim(), 10)).filter(Number.isInteger)
);

/** Stops a task on an upstream error the consumer must handle (see above). */
class TaskUpstreamError extends Error {
  constructor(upstream, message) {
    super(message || `Upstream ${upstream?.source || 'service'} returned HTTP ${upstream?.status}${upstream?.tool ? ` for tool "${upstream.tool}"` : ''}`);
    this.name = 'TaskUpstreamError';
    this.upstream = upstream;
  }

  /** Persisted as the failed task's `status.error`. */
  toTaskError() {
    const status = this.upstream?.status;
    return {
      code: status === 401 ? 'UPSTREAM_UNAUTHORIZED' : status === 403 ? 'UPSTREAM_FORBIDDEN' : 'UPSTREAM_ERROR',
      httpStatus: status,
      message: this.message,
      upstream: this.upstream
    };
  }
}

// Marks a 'tool' message's content as already pruned, so a later pass can
// recognize it and skip re-processing (and so run() can tell whether a given
// _compactIfNeeded() call actually freed anything).
const PRUNE_PREFIX = '[pruned — tool result already consumed by the model, original length ';

// Replaces a stale attachment block (image_url/file) once no tool results are
// left to prune — see _compactIfNeeded()'s second pass.
const ATTACHMENT_PRUNE_PREFIX = '[pruned — attachment already consumed by the model, original media_type ';

// Fraction of task.llm.contextWindow at which pruning kicks in — soft enough
// to act before the hard limit is actually hit on the next turn.
const CONTEXT_WINDOW_SOFT_RATIO = 0.7;

/**
 * AgentExecution — orchestration loop for Case A agents.
 *
 * Runs the full LLM → tool_use → tool_result cycle to completion.
 * Has no knowledge of agent config, credentials, or tracing —
 * it receives a fully prepared task document and drives it to a terminal state.
 *
 * All observability (trace) is handled internally by AiGateway:
 *   a2aSend()        — traces task_start, llm_call, llm_response, completed, input_required, error
 *   a2aCallTool()    — traces mcp_call, mcp_result, mcp_error
 *   a2aDelegateTask() — traces agent_call, a2a_result
 *
 * Terminal states:
 *   completed      — LLM returned end_turn
 *   input-required — LLM returned input_required (paused, awaiting replyTask)
 *   failed         — unhandled error or max turns exceeded
 *   cancelled      — cancelled externally via cancelTask
 *
 * Message history is maintained in OpenAI format:
 *   system:            { role: 'system',    content: string }
 *   user:              { role: 'user',      content: string | Array, metadata?: object }
 *   assistant (text):  { role: 'assistant', content: string }
 *   assistant (tools): { role: 'assistant', content: null, tool_calls: [{ id, type, function: { name, arguments } }] }
 *   tool result:       { role: 'tool',      tool_call_id: string, content: string }
 *
 * Dependencies:
 *   aiGateway      — a2aSend, a2aCallTool, a2aDelegateTask
 *   taskRepository — persists task state and message history (Redis)
 */
const AgentExecution = class AgentExecution {

  /**
   * @param {object} opts
   * @param {object} opts.executionService - Provides a2aSend, a2aCallTool, a2aDelegateTask.
   * @param {object} opts.taskRepository - Persists and queries task state and message history (Redis).
   * @param {object} [opts.telemetry] - ITelemetryAdapter (see blz-ai-gateway's TelemetryResolver).
   *   Omit for a NoopTelemetryAdapter-equivalent (no-op tracing).
   */
  constructor({ executionService, taskRepository, telemetry }) {
    this._executionService = executionService;
    this._taskRepository = taskRepository;
    this._telemetry = telemetry || null;
    // taskId → { span, startedAt } — mirrors Orchestrator._taskSpans. Each
    // run() call is an independent async invocation, not a nested call
    // stack, so later dispatch calls look their root span up by taskId
    // rather than receiving it as a parameter.
    this._taskSpans = new Map();
    // taskId → { bearer, expiresAt } — the end user's bearer token forwarded
    // by the gateway (connection with propagateAuth, see
    // AgentServer._extractCallerAuth). Memory only, never in taskRepository:
    // re-attached (non-enumerable) to the metadata of every MCP tool call /
    // delegation this task makes through the gateway. Dropped when the task
    // ends (an input-required task keeps it until its reply or expiry).
    this._callerBearers = new Map();
  }

  /**
   * Remembers the end user's bearer for a task (in memory only).
   *
   * @param {string} taskId
   * @param {string} bearer
   */
  setCallerBearer(taskId, bearer) {
    if (!taskId || !bearer) return;
    this._sweepCallerBearers();
    this._callerBearers.set(taskId, { bearer, expiresAt: this._bearerExpiresAt(bearer) });
  }

  /**
   * @param {string} taskId
   * @returns {string|null} the task's caller bearer, unless missing or expired
   */
  getCallerBearer(taskId) {
    const entry = this._callerBearers.get(taskId);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this._callerBearers.delete(taskId);
      return null;
    }
    return entry.bearer;
  }

  _withCallerBearer(taskId, metadata) {
    const bearer = this.getCallerBearer(taskId);
    return bearer ? CallerCredentials.attach(metadata, { bearer }) : metadata;
  }

  /**
   * Throws TaskUpstreamError when an upstream error must stop the task
   * (ABORT_ON_UPSTREAM_STATUS) — caught by run(), which fails the task with
   * a structured `status.error`.
   */
  _throwIfAbortingUpstream(upstream, message = null) {
    if (upstream && ABORT_ON_UPSTREAM_STATUS.has(Number(upstream.status))) {
      throw new TaskUpstreamError(upstream, message);
    }
  }

  _sweepCallerBearers() {
    const now = Date.now();
    for (const [taskId, entry] of this._callerBearers) {
      if (entry.expiresAt <= now) this._callerBearers.delete(taskId);
    }
  }

  /**
   * The JWT's own `exp` when readable (no signature check — this is only a
   * memory-retention bound, the gateway/MCP/REST API validate the token), else
   * now + CALLER_BEARER_DEFAULT_TTL_MS.
   */
  _bearerExpiresAt(bearer) {
    try {
      const [, payload] = String(bearer).split('.');
      const exp = payload ? JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))?.exp : null;
      if (Number.isFinite(exp)) return exp * 1000;
    } catch (_) { /* not a JWT */ }
    return Date.now() + CALLER_BEARER_DEFAULT_TTL_MS;
  }

  /**
   * Enables persistent storage for the task repository via Redis.
   *
   * @param {object} opts
   * @param {object} opts.redisConnection - Active Redis connection instance.
   */
  setPersistConnections({ redisConnection }) {
    this._taskRepository.Connection = redisConnection;
  }

  // ─── Public ────────────────────────────────────────────────────────────────

  /**
   * Runs the orchestration loop for a task until it reaches a terminal state.
   * Errors are caught and persisted as a failed task — never rethrown.
   *
   * @param {string}   taskId         - Task ID.
   */
  async run(taskId) {
    let turns = 0;
    let task = null;
    const usage = { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, total: 0 };
    // Size of the request actually billed on the previous turn — distinct from
    // the cumulative `usage` above (which sums every turn). This is what a
    // per-request contextWindow limit has to be checked against.
    let lastInputTokens = 0;
    // Resolved once, on the first turn, from task.metadata.traceparent — present when this task was created by a
    // delegating gateway task, null for a fresh top-level one. Re-applied to
    // `task.metadata` after every repository read below, since each fetch
    // returns a fresh object carrying only what was actually persisted.
    let traceparent = null;
    try {
      do {
        task = await this._taskRepository.markWorking(taskId, turns, usage);

        if (turns === 0) {
          const incomingTraceparent = task.metadata?.traceparent ?? null;
          const rootSpan = this._telemetry?.startSpan('agent.task', {
            'agent.name': task.agentName, 'task.skill': task.skill, 'task.id': task.id,
          }, incomingTraceparent);
          traceparent = rootSpan ? this._telemetry.getTraceParent(rootSpan) : incomingTraceparent;
          if (rootSpan) this._taskSpans.set(task.id, { span: rootSpan, startedAt: Date.now() });
        }
        if (traceparent) task.metadata = { ...task.metadata, traceparent };

        // ── Context window guard ────────────────────────────────────────────
        // Never on the very first turn (nothing has been read into history yet).
        // Prunes stale tool results before building the next request once the
        // previous turn's request approached task.llm.contextWindow; fails fast
        // if there's nothing left to prune and the limit is already exceeded,
        // instead of silently continuing to send ever-larger requests.
        if (turns > 0 && task.llm?.contextWindow) {
          const { messages: compacted, changed } = this._compactIfNeeded(
            task.messages, lastInputTokens, task.llm.contextWindow, task.id
          );
          if (changed) {
            task = await this._taskRepository.updateMessages(task.id, compacted);
            if (traceparent) task.metadata = { ...task.metadata, traceparent };
          }
        }

        const request = {
          taskId: task.id,
          turn: task.status.turns,
          messages: task.messages,
          llm: { ...task.llm, username: task.metadata?.username },
          tools: task.tools?.length ? task.tools : undefined,
          tool_choice: task.tools?.length ? 'auto' : undefined
        };

        // a2aSend handles ALL traces internally:
        const response = await this._executionService.a2aSend(task.id, request, {
          isFirstTurn: turns === 0,
          taskContext: { agentName: task.agentName, skill: task.skill, metadata: task.metadata },
          turns
        }, task.metadata);

        this._addUsage(usage, response.usage);
        lastInputTokens = response.usage?.inputTokens ?? 0;

        // ── input_required ────────────────────────────────────────────────────
        if (response.stopReason === 'input_required') {
          const messages = [...task.messages, { role: 'assistant', content: response.message }];
          await this._taskRepository.markInputRequired(task.id, response.question, messages, usage);
          this._endTaskSpan(task.id, { status: 'OK', outcome: 'input_required' });
          return;
        }

        // ── end_turn ──────────────────────────────────────────────────────────
        if (response.stopReason === 'end_turn') {
          await this._taskRepository.markCompleted(task.id, response.message, usage);
          this._endTaskSpan(task.id, { status: 'OK', outcome: 'completed' });
          return;
        }

        // ── max_tokens: the model was cut at its output limit ─────────────────
        // Complete with the partial text and a warning; any tool call in a cut reply is
        // incomplete, so it is never run.
        if (response.stopReason === 'max_tokens') {
          const warning = { code: 'RESPONSE_TRUNCATED', message: 'The model reached its output token limit (max_tokens); the result is partial.' };
          await this._taskRepository.markCompleted(task.id, response.message ?? '', usage, undefined, warning);
          this._endTaskSpan(task.id, { status: 'OK', outcome: 'truncated' });
          return;
        }

        // ── content_filter: the provider withheld the reply ──────────────────
        if (response.stopReason === 'content_filter') {
          throw Object.assign(new Error('The provider filtered the response (content_filter)'), { code: 'CONTENT_FILTERED', httpStatus: 422 });
        }

        // ── tool_use ──────────────────────────────────────────────────────────
        if (response.stopReason === 'tool_use') {
          const toolCalls = response.toolCalls || [];

          const requestToolsMessage = {
            role: 'assistant',
            content: null,
            tool_calls: toolCalls.map(tc => ({
              id: tc.id,
              type: 'function',
              function: { name: tc.name, arguments: JSON.stringify(tc.input) }
            }))
          };

          await this._taskRepository.updateRequestTools(task.id, requestToolsMessage, usage);

          // Dispatch all tool calls in parallel.
          const toolResults = await Promise.all(
            toolCalls.map(call => this._dispatchToolCall(task, call))
          );

          // a2a__ delegations bill their own sub-task and report it back in
          // r.usage (see _dispatchToolCall) — fold it into this task's total so
          // delegated cost isn't silently dropped from the running total.
          for (const r of toolResults) {
            this._addUsage(usage, r.usage);
          }

          const toolResultMessages = toolResults.map(r => ({
            role: 'tool',
            tool_call_id: r.tool_use_id,
            content: this._executionService.normalizeMcpContent(r.content)
          }));

          await this._taskRepository.updateToolsResult(task.id, toolResultMessages);

        } else {
          throw new Error(`Unexpected stopReason: "${response.stopReason}"`);
        }
        turns++;
      } while (turns < task.maxTurns);
      await this._taskRepository.markFailed(task.id, `[AgentExecution] Max turns (${task.maxTurns}) exceeded`, usage);
      this._endTaskSpan(taskId, { status: 'ERROR', outcome: 'max_turns_exceeded' });
    } catch (err) {
      // A coded gateway rejection (e.g. 402 TASK_BUDGET_EXCEEDED, 429 QUOTA_EXCEEDED) keeps its
      // code/status on the failed task, like an upstream error does — the consumer can tell them apart.
      const taskError = err instanceof TaskUpstreamError ? err.toTaskError()
        : (err?.code && Number.isInteger(err?.httpStatus)) ? { code: err.code, httpStatus: err.httpStatus, message: err.message }
          : undefined;
      await this._taskRepository.markFailed(taskId, err.message, usage, undefined, taskError).catch(() => { });
      this._endTaskSpan(taskId, { status: 'ERROR', outcome: 'error', error: err });
    }
  }

  /**
   * Ends the root `agent.task` span for a task (if one was started) and
   * removes it from `_taskSpans`. Mirrors Orchestrator._endTaskSpan. Safe to
   * call even if telemetry is disabled or the task was never registered.
   *
   * @param {string} taskId
   * @param {object} opts
   * @param {'OK'|'ERROR'} opts.status
   * @param {string} opts.outcome - 'completed' | 'input_required' | 'max_turns_exceeded' | 'error'
   * @param {Error}  [opts.error]
   */
  _endTaskSpan(taskId, { status, outcome, error } = {}) {
    // Terminal outcome → the forwarded caller bearer is no longer needed.
    // input_required keeps it: the task resumes on replyTask (which may
    // refresh it) — or it ages out via its expiry.
    if (outcome !== 'input_required') this._callerBearers.delete(taskId);
    const entry = this._taskSpans.get(taskId);
    if (!entry) return;
    entry.span.setAttribute('task.outcome', outcome);
    entry.span.setAttribute('task.duration_ms', Date.now() - entry.startedAt);
    if (error) entry.span.recordException(error);
    entry.span.setStatus(status);
    entry.span.end();
    this._taskSpans.delete(taskId);
  }

  /**
   * Folds one LLM/delegated-task usage reading into the task's running cumulative
   * `usage` (mutated in place) — inputTokens, outputTokens, and Claude's
   * cacheWriteTokens/cacheReadTokens all count as tokens actually processed (and
   * billed, just at different rates), so `total` must include all four or it
   * silently understates real consumption by however much of the prompt was
   * served from/written to cache.
   *
   * @param {object} usage - Running cumulative usage, mutated in place.
   * @param {object} [delta] - One usage reading to add (a single LLM response's
   *                           usage, or a delegated sub-task's own cumulative usage).
   */
  _addUsage(usage, delta) {
    usage.inputTokens      += delta?.inputTokens      ?? 0;
    usage.outputTokens     += delta?.outputTokens     ?? 0;
    usage.cacheWriteTokens += delta?.cacheWriteTokens ?? 0;
    usage.cacheReadTokens  += delta?.cacheReadTokens  ?? 0;
    usage.total = usage.inputTokens + usage.outputTokens + usage.cacheWriteTokens + usage.cacheReadTokens;
  }

  // ─── Public task methods ───────────────────────────────────────────────────

  /** @param {object} doc @returns {Promise<object>} Saved task. */
  async saveTask(doc) { return this._taskRepository.save(doc); }

  /** @param {string} taskId @returns {Promise<object|null>} */
  async getTask(taskId) { return this._taskRepository.get(taskId); }

  /** @param {string} taskId @returns {Promise<object>} Task with state 'cancelled'. */
  async markCancelled(taskId) { return this._taskRepository.markCancelled(taskId); }

  /**
   * @param {string} taskId
   * @param {string} errorMessage
   * @returns {Promise<object>} Task with state 'failed'.
   */
  async markFailed(taskId, errorMessage) { return this._taskRepository.markFailed(taskId, errorMessage); }

  /** @param {string} taskId @returns {Promise<void>} */
  async deleteTask(taskId) { return this._taskRepository.delete(taskId); }

  /**
   * Overwrites a task's message history — used by AgentServer.replyTask() to
   * persist a reply appended to the paused conversation BEFORE run() re-reads
   * it, since run() always fetches messages fresh from the repository.
   * @param {string} taskId
   * @param {Array}  messages
   * @returns {Promise<object>} Updated task.
   */
  async updateMessages(taskId, messages) { return this._taskRepository.updateMessages(taskId, messages); }

  /**
   * @param {string} taskId
   * @param {number} [turns=0]
   * @returns {Promise<object>} Task with state 'working'.
   */
  async markWorking(taskId, turns = 0) { return this._taskRepository.markWorking(taskId, turns); }

  // ─── Context window guard ──────────────────────────────────────────────────

  /**
   * Prunes stale `tool` messages once the previous turn's request approached
   * `contextWindow`, so the next request doesn't keep growing by resending raw
   * tool output (e.g. full document text from blazedpath__read_source) that the
   * model already consumed and extracted from in an earlier turn.
   *
   * Only the trailing contiguous run of `tool` messages — the batch the model
   * is about to react to — is left untouched; every earlier `tool` message is
   * replaced with a short placeholder. Already-pruned messages are left as-is.
   *
   * If that alone doesn't free anything (no earlier `tool` messages exist —
   * e.g. a long chat conversation with attached files but no tool calls),
   * falls back to a second pass: stale attachment blocks (image_url/file) in
   * earlier `user` messages are replaced the same way. The base64 payload of
   * an image/PDF a user attached several turns ago has already been read by
   * the model and is just dead weight on every request since — the most
   * recent `user` message is left untouched in case it's still in play.
   *
   * @param {Array}  messages       - task.messages (OpenAI format).
   * @param {number} lastInputTokens - inputTokens billed on the previous turn.
   * @param {number} contextWindow   - task.llm.contextWindow.
   * @param {string} taskId          - for the fail-fast error message only.
   * @returns {{ messages: Array, changed: boolean }} `messages` unchanged
   *          (same reference) when below the soft threshold; a new array with
   *          prunable entries replaced otherwise.
   * @throws {Error} If nothing is left to prune and lastInputTokens has already
   *         reached contextWindow — better to fail clearly than keep sending
   *         requests that silently exceed the configured limit.
   */
  _compactIfNeeded(messages, lastInputTokens, contextWindow, taskId) {
    if (lastInputTokens < contextWindow * CONTEXT_WINDOW_SOFT_RATIO) {
      return { messages, changed: false };
    }

    let latestBatchStart = messages.length;
    for (let i = messages.length - 1; i >= 0 && messages[i]?.role === 'tool'; i--) {
      latestBatchStart = i;
    }

    let changed = false;
    let next = messages.map((m, i) => {
      if (i >= latestBatchStart || m.role !== 'tool') return m;
      const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      if (content.startsWith(PRUNE_PREFIX)) return m;
      changed = true;
      return { ...m, content: `${PRUNE_PREFIX}${content.length} chars omitted]` };
    });

    if (!changed) {
      const lastUserIndex = next.map(m => m.role).lastIndexOf('user');
      next = next.map((m, i) => {
        if (i === lastUserIndex || m.role !== 'user' || !Array.isArray(m.content)) return m;
        const prunedContent = m.content.map(block => {
          if (block.type !== 'image_url' && block.type !== 'file') return block;
          changed = true;
          const dataUrl    = block.image_url?.url || block.file?.file_data || '';
          const mediaType  = dataUrl.match(/^data:([^;]+);/)?.[1] || 'unknown';
          const filename    = block.file?.filename;
          return { type: 'text', text: `${ATTACHMENT_PRUNE_PREFIX}${mediaType}${filename ? ` (${filename})` : ''}]` };
        });
        return { ...m, content: prunedContent };
      });
    }

    if (!changed && lastInputTokens >= contextWindow) {
      throw new Error(
        `[AgentExecution] Context window exceeded for task ${taskId}: last turn used ` +
        `${lastInputTokens} input tokens against a configured contextWindow of ${contextWindow}, ` +
        `and no further tool results or attachments are available to prune.`
      );
    }

    return { messages: next, changed };
  }

  // ─── Tool dispatch ─────────────────────────────────────────────────────────

  /**
   * Dispatches a single tool call to either A2A delegation or MCP execution.
   *
   * Tool name conventions:
   *   a2a__{agentName}__{skillName} — delegated to a sub-agent via a2aDelegateTask
   *   mcp__{toolName}               — executed via a2aCallTool (prefix stripped before call)
   *   {toolName}                    — executed via a2aCallTool (no prefix)
   *
   * @param {object} task - Current task (used for parentTaskId, role, username, usage).
   * @param {object} call - Tool call from the LLM: { id, name, input }
   * @returns {Promise<{ tool_use_id: string, is_error: boolean, content: string, usage?: { inputTokens: number, outputTokens: number } }>}
   *          `usage` is only present for a2a__ delegations — the sub-task's own
   *          billed cost, to be folded into this task's running total by run().
   */
  async _dispatchToolCall(task, call) {
    const rootSpan = this._taskSpans.get(task.id)?.span;

       // A2A delegation — AiGateway handles trace, auth, polling, and usage accumulation.
    if (call.name.startsWith('a2a__')) {
      const [, agentName, skillName] = call.name.split('__');
      // Local child span for this dispatch hop — makes fan-out across
      // parallel tool calls visible, and gives the downstream gateway call
      // the correct immediate parent (not always the task root). Mirrors
      // Orchestrator.delegateTask()'s own 'agent.delegate' span.
      const delegateSpan = this._telemetry?.startSpan('agent.delegate', {
        'agent.name': agentName, 'agent.skill': skillName, 'task.id': task.id,
      }, rootSpan);
      const traceparent = delegateSpan ? this._telemetry.getTraceParent(delegateSpan) : task.metadata?.traceparent;
      const metadata = this._withCallerBearer(task.id, { ...task.metadata, traceparent });

      await this._taskRepository.updateCallTool(task.id, `call agent  ${call.name}`, { instruction: call.input.task, metadata, usage: task.usage });
      let delegated;
      try {
        delegated = await this._executionService.a2aDelegateTask({
          parentTaskId: task.id,
          agentName,
          skill: skillName,
          instruction: call.input.task,
          data: call.input,
          metadata // Preserve parent task metadata (+ this hop's traceparent) for the sub-agent.
        });
        delegateSpan?.setAttribute('tool.is_error', !!delegated?.isError);
        delegateSpan?.setStatus(delegated?.isError ? 'ERROR' : 'OK');
        delegateSpan?.end();
      } catch (err) {
        delegateSpan?.recordException(err);
        delegateSpan?.setStatus('ERROR');
        delegateSpan?.end();
        throw err;
      }
      const { artifact, isError, usage, upstream } = delegated;
      // Sub-task stopped by an upstream error (e.g. 401) → stop this one too.
      this._throwIfAbortingUpstream(upstream, typeof artifact === 'string' ? artifact : null);
      // usage travels back in the return value, not via a shared reference —
      // this call crosses the gateway/agent-server process boundary (see
      // Orchestrator.delegateTask()). run() folds it into the task's total.
      return { tool_use_id: call.id, is_error: isError, content: artifact, usage };
    }

    // MCP tool call — AiGateway handles trace and auth.
    // Strip the 'mcp__' prefix before forwarding to the gateway.
    const mcpToolName = call.name.startsWith('mcp__')
      ? call.name.slice(5)
      : call.name;

    const toolSpan = this._telemetry?.startSpan('mcp.tool.call', { 'tool.name': mcpToolName, 'task.id': task.id }, rootSpan);
    const toolTraceparent = toolSpan ? this._telemetry.getTraceParent(toolSpan) : task.metadata?.traceparent;
    const toolMetadata = this._withCallerBearer(task.id, { ...task.metadata, traceparent: toolTraceparent });

    await this._taskRepository.updateCallTool(task.id, `call tool  ${mcpToolName}`, { input: call.input, metadata: toolMetadata, usage: task.usage });
    let result;
    try {
      result = await this._executionService.a2aCallTool(task.id, mcpToolName, call.input, toolMetadata);
      toolSpan?.setAttribute('tool.is_error', !!result?.isError);
      toolSpan?.setStatus(result?.isError ? 'ERROR' : 'OK');
      toolSpan?.end();
    } catch (err) {
      toolSpan?.recordException(err);
      toolSpan?.setStatus('ERROR');
      toolSpan?.end();
      // An RPC error that still carries an upstream status (see the gateway's
      // AiGatewayDispatcher / AiGatewayClient*._rpcError) stops the task the
      // same way a tool result with `upstream` does, below.
      this._throwIfAbortingUpstream(err?.upstream ?? null, err?.message);
      return { tool_use_id: call.id, is_error: true, content: err.message };
    }
    // Outside the try above on purpose — its catch turns any throw into a tool
    // error for the LLM, which is exactly what an aborting status must avoid.
    // A result mapped by a tool transformation's errorMapping is not an error for the LLM but
    // keeps `upstream`: its abort statuses still stop the task.
    this._throwIfAbortingUpstream(result?.upstream ?? null);
    return { tool_use_id: call.id, is_error: result?.isError, content: result?.content };
  }

};

module.exports = AgentExecution;
module.exports.TaskUpstreamError = TaskUpstreamError;
