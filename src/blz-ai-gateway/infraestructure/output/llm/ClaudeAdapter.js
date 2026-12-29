// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const Anthropic = require("@anthropic-ai/sdk");
const path = require("path");
const { loadCard } = require("../../../application/helper/CardLoader.js");

module.exports = class ClaudeAdapter {

  /** Honours request.responseFormat with a tool whose input_schema is the requested schema. */
  get supportsStructuredOutputs() { return true; }

  get id() {
    return "Claude";
  }

  get card() {
    return loadCard(path.join(__dirname, "ClaudeAdapter.card.yaml"));
  }

  /**
   * Receives an OpenAI-format request from LlmProvider and translates
   * it into Claude's native wire format before calling the Anthropic API.
   *
   * REQUEST (OpenAI format from LlmProvider):
   *   llm:       { id, model, maxTokens, temperature, topP, topK, presencePenalty, frequencyPenalty, stopSequences, responseFormat }
   *   messages:  OpenAI messages array (system, user, assistant, tool)
   *   tools:     [{ type: 'function', function: { name, description, parameters } }]
   *   tool_choice: 'auto' | 'none' | { type: 'function', function: { name } }
   *   resources: []
   *
   * TRANSLATION:
   *   system message         → extracted as top-level `system` param
   *   assistant + tool_calls → { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] }
   *   tool result            → { role: 'user', content: [{ type: 'tool_result', tool_use_id, content }] }
   *   OpenAI tools           → { name, description, input_schema }
   *   tool_choice object     → { type: 'tool', name }; 'required' → { type: 'any' }; 'none' → { type: 'none' }; else { type: 'auto' }
   *
   * RESPONSE (normalized):
   *   message:    string | null
   *   toolCalls:  [{ id, name, input }]
   *   stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'content_filter'
   *   usage:      { inputTokens, outputTokens, total }
   *   latency:    number
   */
  async send(apiKey, request, { signal, baseUrl } = {}) {
    // maxRetries 0: retries are the gateway's (LlmCallPipeline / routing.defaults.retry),
    // so they follow its policy and show up in its metrics, instead of hidden SDK retries.
    // baseUrl: the key's own endpoint (a proxy / gateway in front of Anthropic), if it has one.
    const client = new Anthropic({ apiKey, maxRetries: 0, ...(baseUrl ? { baseURL: baseUrl } : {}) });
    const start = Date.now();
    const params = this._buildParams(request);

    // request.llm.responseFormat === "stream" was previously handled by setting
    // params.stream = true and passing it straight to messages.create() — which
    // then returns an async-iterable Stream of raw SSE events, not a Message, so
    // response.content/response.usage/response.stop_reason below were reading
    // properties that don't exist on that object. The SDK's messages.stream()
    // helper is the correct way to get a real streaming request (lower
    // time-to-first-byte on the wire) while still resolving to the same
    // consolidated Message shape the rest of this method already expects.
    // Callers that consume token-by-token chunks use stream() below instead.
    const response = request.llm.responseFormat === "stream"
      ? await client.messages.stream(params, { signal }).finalMessage()
      : await client.messages.create(params, { signal });

    return this._fromStructured(this._toResponse(response, start), request);
  }

  /**
   * Same request as send(), streamed: yields { type: 'text', text } per text
   * delta, { type: 'tool_call_delta', index, id?, name?, arguments } per piece
   * of a tool call's JSON input (`index` = its position in the final
   * `toolCalls`; `id`/`name` on its first delta) and a final
   * { type: 'done', response } built from the SDK's consolidated final message
   * (same shape as send(), incl. tool calls and cache-aware usage).
   */
  async *stream(apiKey, request, { signal, baseUrl } = {}) {
    // baseUrl: the key's own endpoint (a proxy / gateway in front of Anthropic), if it has one.
    const client = new Anthropic({ apiKey, maxRetries: 0, ...(baseUrl ? { baseURL: baseUrl } : {}) });
    const start = Date.now();
    const stream = client.messages.stream(this._buildParams(request), { signal });

    // Structured output is a forced tool turned back into text: its input is not a tool call.
    const toolDeltas = !request.responseFormat;
    const toolIndex = new Map(); // content block index → position among tool_use blocks
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) {
        yield { type: 'text', text: event.delta.text };
      } else if (toolDeltas && event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
        const index = toolIndex.size;
        toolIndex.set(event.index, index);
        yield { type: 'tool_call_delta', index, id: event.content_block.id, name: event.content_block.name, arguments: '' };
      } else if (toolDeltas && event.type === 'content_block_delta' && event.delta?.type === 'input_json_delta' && event.delta.partial_json && toolIndex.has(event.index)) {
        yield { type: 'tool_call_delta', index: toolIndex.get(event.index), arguments: event.delta.partial_json };
      }
    }
    const response = this._fromStructured(this._toResponse(await stream.finalMessage(), start), request);
    // Structured output arrives as a tool input, not as text deltas: send it as one text event.
    if (request.responseFormat && response.message) yield { type: 'text', text: response.message };
    yield { type: 'done', response };
  }

  _buildParams(request) {
    // Every system message (joined) — Claude takes them as a top-level param, not in messages[]
    const system = request.messages.filter(m => m.role === 'system').map(m => (typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content) ? m.content.filter(b => b?.type === 'text').map(b => b.text).join('\n') : '')).filter(Boolean).join('\n\n');

    // Translate remaining messages from OpenAI format → Claude wire format
    // then merge consecutive tool results into one user message (Claude requirement)
    const messages = this._addConversationCacheBreakpoint(this._mergeToolResults(
      request.messages
        .filter(m => m.role !== 'system')
        .flatMap(m => this._toClaudeMessage(m))
    ));

    const params = {
      model:      request.llm.model     || "claude-sonnet-4-6",
      max_tokens: request.llm.maxTokens || 4096,
      messages
    };

    // Cache breakpoint on the system prompt — it's identical on every turn of a
    // task (same identity/skills/operating rules), so from turn 2 onward Claude
    // reuses the cached prefix instead of billing full input price for it again.
    if (system) {
      params.system = [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }];
    }

    if (request.llm.temperature      !== undefined) params.temperature       = request.llm.temperature;
    if (request.llm.topP             !== undefined) params.top_p             = request.llm.topP;
    if (request.llm.topK             !== undefined) params.top_k             = request.llm.topK;
    if (request.llm.presencePenalty  !== undefined) params.presence_penalty  = request.llm.presencePenalty;
    if (request.llm.frequencyPenalty !== undefined) params.frequency_penalty = request.llm.frequencyPenalty;
    if (request.llm.stopSequences?.length)          params.stop_sequences    = request.llm.stopSequences;
    if (request.resources?.length)                  params.resources         = request.resources;

    // Translate OpenAI tools → Claude tool format
    if (request.tools?.length) {
      params.tools = request.tools.map(t => ({
        name:         t.function.name,
        description:  t.function.description,
        input_schema: t.function.parameters
      }));
      // Cache breakpoint on the last tool — the tool catalog is also identical
      // across every turn of a task, so it caches as its own prefix segment.
      params.tools[params.tools.length - 1].cache_control = { type: 'ephemeral' };

      // Translate OpenAI tool_choice → Claude tool_choice
      const tc = request.tool_choice;
      if (tc && typeof tc === 'object' && tc.function?.name) {
        params.tool_choice = { type: 'tool', name: tc.function.name };
      } else if (tc === 'required') {
        params.tool_choice = { type: 'any' };
      } else if (tc === 'none') {
        params.tool_choice = { type: 'none' };
      } else {
        params.tool_choice = { type: 'auto' };
      }
    }

    // Structured outputs (request.responseFormat): Claude answers through a tool whose
    // input_schema is the requested schema; the tool is forced when the caller has no tools of
    // its own, otherwise one tool call is required (theirs or the output one). See _fromStructured.
    if (request.responseFormat) {
      const outputTool = ClaudeAdapter.outputTool(request.responseFormat);
      params.tools = [...(params.tools ?? []), outputTool];
      const callerChoice = params.tool_choice?.type;
      if (callerChoice !== 'tool') {
        // Only the output tool, or the caller said "none" for its own tools → force the output tool.
        params.tool_choice = params.tools.length === 1 || callerChoice === 'none' ? { type: 'tool', name: outputTool.name } : { type: 'any' };
      }
    }

    return params;
  }

  /** The tool Claude answers structured outputs with (name derived from the schema name). */
  static outputTool(responseFormat) {
    const js = responseFormat.json_schema ?? {};
    const base = String(js.name || 'json').replace(/[^a-zA-Z0-9_-]/g, '_');
    return {
      name: `respond_with_${base}`.slice(0, 64),
      description: js.description || 'Give the final answer by calling this tool: its input is the answer, as JSON matching the schema.',
      input_schema: js.schema ?? { type: 'object' },
    };
  }

  /** The output tool's call becomes `message` (the JSON text, as OpenAI returns it); other calls stay tool calls. */
  _fromStructured(response, request) {
    if (!request.responseFormat) return response;
    const name = ClaudeAdapter.outputTool(request.responseFormat).name;
    const output = response.toolCalls.find(tc => tc.name === name);
    if (!output) return response;
    const rest = response.toolCalls.filter(tc => tc !== output);
    return { ...response, message: JSON.stringify(output.input ?? {}), toolCalls: rest, stopReason: rest.length ? 'tool_use' : 'end_turn' };
  }

  _toResponse(response, start) {
    const cacheWriteTokens = response.usage.cache_creation_input_tokens ?? 0;
    const cacheReadTokens  = response.usage.cache_read_input_tokens ?? 0;
    const usage = {
      inputTokens:  response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      cacheWriteTokens,
      cacheReadTokens,
      // Cache reads/writes are real tokens Claude processed (and billed, just at
      // different rates) — input_tokens/output_tokens alone would understate actual
      // consumption by however much of the prompt was served from/written to cache.
      total: response.usage.input_tokens + response.usage.output_tokens + cacheWriteTokens + cacheReadTokens
    };

    if (response.stop_reason === "tool_use") {
      return {
        message:   null,
        toolCalls: response.content
          .filter(b => b.type === "tool_use")
          .map(b => ({ id: b.id, name: b.name, input: b.input })),
        stopReason: "tool_use",
        usage,
        latency: Date.now() - start
      };
    }

    return {
      message:    response.content.filter(b => b.type === "text").map(b => b.text).join("\n"),
      toolCalls:  [],
      stopReason: response.stop_reason === 'max_tokens' ? 'max_tokens' : response.stop_reason === 'refusal' ? 'content_filter' : 'end_turn',
      usage,
      latency: Date.now() - start
    };
  }

  // ── Message translation: OpenAI format → Claude wire format ─────────────────

  /**
   * Translates a single OpenAI-format message to Claude wire format.
   * Returns an array because tool results may need grouping.
   *
   * OpenAI assistant + tool_calls:
   *   { role: 'assistant', tool_calls: [{ id, type, function: { name, arguments } }] }
   *   → { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] }
   *
   * OpenAI tool result:
   *   { role: 'tool', tool_call_id, content }
   *   → { role: 'user', content: [{ type: 'tool_result', tool_use_id, content }] }
   *   Note: consecutive tool results are grouped into one user message by _groupMessages()
   *
   * Plain user/assistant → pass through, translating any OpenAI-style binary
   * blocks (image_url, file) in an array `content` into Claude's native
   * image/document blocks — see _toClaudeContent().
   */
  _toClaudeMessage(m) {
    // Assistant turn with tool calls
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      // Text the model wrote before calling the tools is kept, ahead of the tool_use blocks.
      const text = typeof m.content === 'string' && m.content ? [{ type: 'text', text: m.content }] : [];
      return [{
        role:    'assistant',
        content: [...text, ...m.tool_calls.map(tc => ({
          type:  'tool_use',
          id:    tc.id,
          name:  tc.function.name,
          input: JSON.parse(tc.function.arguments)
        }))]
      }];
    }

    // Tool result → Claude expects grouped under role: 'user'
    // Multiple consecutive tool results are collapsed into one user message
    if (m.role === 'tool') {
      return [{
        role:    'user',
        content: [{
          type:        'tool_result',
          tool_use_id: m.tool_call_id,
          content:     typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
        }]
      }];
    }

    // Plain user or assistant text → pass through (translating binary blocks, if any)
    return [{ role: m.role, content: Array.isArray(m.content) ? this._toClaudeContent(m.content) : m.content }];
  }

  /**
   * Translates an OpenAI-style content block array into Claude's native block
   * shapes. Only image_url and file blocks need translation — text blocks
   * (including attachments already normalized to plain text upstream, e.g. a
   * converted .docx) pass through unchanged.
   *
   *   { type: 'image_url', image_url: { url: 'data:<mime>;base64,<data>' } }
   *     → { type: 'image', source: { type: 'base64', media_type, data } }
   *
   *   { type: 'file', file: { filename, file_data: 'data:<mime>;base64,<data>' } }
   *     → { type: 'document', source: { type: 'base64', media_type, data } }
   *       (Claude reads PDFs natively as documents — one block per page, text + vision.)
   */
  _toClaudeContent(blocks) {
    return blocks.map(b => {
      if (b.type === 'image_url') {
        if (/^https?:\/\//i.test(b.image_url?.url ?? '')) return { type: 'image', source: { type: 'url', url: b.image_url.url } };
        const { mediaType, data } = this._decodeDataUrl(b.image_url.url);
        return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
      }
      if (b.type === 'file') {
        const { mediaType, data } = this._decodeDataUrl(b.file.file_data);
        return { type: 'document', source: { type: 'base64', media_type: mediaType, data } };
      }
      return b;
    });
  }

  /** Splits a `data:<mime>;base64,<data>` URI into its media type and raw base64 payload. */
  _decodeDataUrl(dataUrl) {
    const match = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl ?? '');
    if (!match) {
      throw Object.assign(new Error(`Claude: an attachment must be a base64 data URL (or an https image URL), got: ${String(dataUrl).slice(0, 40)}...`), { httpStatus: 400, code: 'INVALID_LLM_REQUEST' });
    }
    return { mediaType: match[1], data: match[2] };
  }

  /**
   * Post-processes Claude messages to merge consecutive tool_result user messages
   * into a single user message with multiple tool_result blocks.
   * Claude requires all tool results for a turn to be in one user message.
   *
   * Called by send() after _toClaudeMessage() maps individual messages.
   */
  _mergeToolResults(messages) {
    const merged = [];
    for (const msg of messages) {
      const prev = merged[merged.length - 1];
      const isToolResult = msg.role === 'user' && Array.isArray(msg.content) && msg.content[0]?.type === 'tool_result';
      const prevIsToolResult = prev?.role === 'user' && Array.isArray(prev?.content) && prev?.content[0]?.type === 'tool_result';

      if (isToolResult && prevIsToolResult) {
        // Merge into the previous user message
        prev.content.push(...msg.content);
      } else {
        merged.push(msg);
      }
    }
    return merged;
  }

  /**
   * Marks the last content block of the last message as a cache breakpoint,
   * so the growing conversation caches incrementally turn over turn — not
   * just the static system/tools prefix. Since `messages` on every turn is
   * the previous turn's `messages` plus new content appended (no earlier
   * message is ever rewritten, aside from B.2's pruning in AgentExecution.js,
   * which is an intentional cache-busting content change), this turn's
   * breakpoint becomes a cache READ for the next turn: only the content
   * appended since is billed at full price, everything before — including
   * large raw tool results (e.g. read_source document dumps) — is served
   * from cache instead of being re-billed on every subsequent turn.
   *
   * This is the 3rd of the 4 breakpoints Anthropic allows per request (the
   * other 2 are on `system` and the last `tools` entry).
   */
  _addConversationCacheBreakpoint(messages) {
    if (!messages.length) return messages;

    const last = messages[messages.length - 1];
    const content = typeof last.content === 'string'
      ? [{ type: 'text', text: last.content, cache_control: { type: 'ephemeral' } }]
      : last.content.map((block, i, arr) =>
          i === arr.length - 1 ? { ...block, cache_control: { type: 'ephemeral' } } : block
        );

    return [...messages.slice(0, -1), { ...last, content }];
  }
};