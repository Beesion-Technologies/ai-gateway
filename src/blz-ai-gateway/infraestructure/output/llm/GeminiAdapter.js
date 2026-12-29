// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const { GoogleGenerativeAI } = require("@google/generative-ai");
const { pcmToWav } = require("./base/Speech.js");

/** The samples of a WAV file (its `data` chunk); the whole buffer after the header if it can't be found. */
function wavData(wav) {
  let i = 12;
  while (i + 8 <= wav.length) {
    const id = wav.toString('ascii', i, i + 4);
    const size = wav.readUInt32LE(i + 4);
    if (id === 'data') return wav.subarray(i + 8, Math.min(wav.length, i + 8 + size));
    i += 8 + size + (size % 2);
  }
  return wav.subarray(44);
}
const path = require("path");
const { loadCard } = require("../../../application/helper/CardLoader.js");

const GeminiAdapter = class GeminiAdapter {

  get id() {
    return "Gemini";
  }

  /** Honours request.responseFormat through responseMimeType/responseSchema. */
  get supportsStructuredOutputs() { return true; }

  /**
   * JSON Schema → Gemini's schema (an OpenAPI 3.0 subset): keeps type, format, description,
   * enum, items, properties, required, nullable, min/maxItems; `type: [x, 'null']` becomes
   * `type: x, nullable: true`; drops what Gemini rejects (additionalProperties, $schema, strict…).
   */
  static toGeminiSchema(schema) {
    if (!schema || typeof schema !== 'object') return schema;
    const out = {};
    let type = schema.type;
    if (Array.isArray(type)) {
      if (type.includes('null')) out.nullable = true;
      type = type.find(t => t !== 'null');
    }
    if (type) out.type = type;
    for (const key of ['format', 'description', 'enum', 'nullable', 'minItems', 'maxItems', 'required']) {
      if (schema[key] !== undefined) out[key] = schema[key];
    }
    if (schema.items) out.items = GeminiAdapter.toGeminiSchema(schema.items);
    if (schema.properties) {
      out.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, GeminiAdapter.toGeminiSchema(v)]));
    }
    return out;
  }

  get card() {
    return loadCard(path.join(__dirname, "GeminiAdapter.card.yaml"));
  }

  /**
   * Receives an OpenAI-format request from LlmProvider and translates
   * it into Gemini's native wire format before calling the Google AI API.
   *
   * REQUEST (OpenAI format from LlmProvider):
   *   llm:          { id, model, maxTokens, temperature, topP, topK, stopSequences }
   *   messages:     OpenAI messages array (system, user, assistant, tool)
   *   tools:        [{ type: 'function', function: { name, description, parameters } }]
   *   tool_choice:  'auto' | 'none' | { type: 'function', function: { name } }
   *
   * TRANSLATION:
   *   system message         → extracted as top-level systemInstruction param
   *   assistant + tool_calls → { role: 'model', parts: [{ functionCall: { name, args } }] }
   *   tool result            → { role: 'user',  parts: [{ functionResponse: { name, response } }] }
   *   OpenAI tools           → { functionDeclarations: [{ name, description, parameters }] }
   *   tool_choice object     → { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [name] } }
   *   tool_choice 'auto'     → { functionCallingConfig: { mode: 'AUTO' } }
   *   tool_choice 'none'     → { functionCallingConfig: { mode: 'NONE' } }
   *
   * RESPONSE (normalized):
   *   message:    string | null
   *   toolCalls:  [{ id, name, input }]
   *   stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'content_filter'
   *   usage:      { inputTokens, outputTokens, total }
   *   latency:    number
   *
   * Note: presencePenalty, frequencyPenalty, resources, and responseFormat (stream)
   * are not supported by the Gemini API and are intentionally omitted.
   */
  /** Embeddings with the Gemini API (batchEmbedContents); Gemini reports no token usage. */
  async embed(apiKey, { model, input }, { signal } = {}) {
    const genAI = new GoogleGenerativeAI(apiKey);
    const embedder = genAI.getGenerativeModel({ model: model || 'text-embedding-004' });
    const response = await embedder.batchEmbedContents({
      requests: input.map(text => ({ content: { role: 'user', parts: [{ text }] } })),
    }, { signal });
    return {
      data: (response.embeddings ?? []).map((e, index) => ({ index, embedding: e.values })),
      usage: { inputTokens: null },
    };
  }

  /**
   * Text-to-speech with Gemini's TTS models (generateContent with responseModalities AUDIO).
   * Older models (gemini-2.5-*-tts) return raw 16-bit mono PCM (`audio/L16;rate=24000`), newer
   * ones (gemini-3.8-flash-tts) an already containerized `audio/wav` — only raw PCM gets a WAV
   * header (wrapping a WAV again corrupts it), and pcm out of a WAV is its `data` chunk.
   * Served as wav (default) or raw pcm; other formats → 400.
   * The key goes in the x-goog-api-key header, never in the query string.
   */
  async speak(apiKey, { model, input, voice, responseFormat, instructions }, { signal } = {}) {
    const format = responseFormat || 'wav';
    if (!['wav', 'pcm'].includes(format)) {
      throw Object.assign(new Error(`Gemini speech supports response_format wav or pcm, not "${format}"`), { status: 400 });
    }
    const text = instructions ? `${instructions}\n\n${input}` : input;
    const body = {
      contents: [{ role: 'user', parts: [{ text }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice || 'Kore' } } },
      },
    };
    const res = await fetch(`${GeminiAdapter.API_URL}/models/${encodeURIComponent(model || GeminiAdapter.DEFAULT_TTS_MODEL)}:generateContent`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(`Gemini speech failed: ${res.status} ${json?.error?.message ?? ''}`.trim()), { status: res.status });
    const part = json?.candidates?.[0]?.content?.parts?.find(p => p.inlineData?.data);
    if (!part) throw Object.assign(new Error('Gemini speech returned no audio'), { status: 502 });
    const bytes = Buffer.from(part.inlineData.data, 'base64');
    const mime = String(part.inlineData.mimeType ?? '').toLowerCase();
    const isWav = /^audio\/(x-)?wav/.test(mime) || (bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE');
    const rate = (isWav ? bytes.readUInt32LE(24) : null) || Number(/rate=(\d+)/.exec(mime)?.[1]) || 24000;
    const pcm = isWav ? wavData(bytes) : bytes;
    return {
      buffer: format === 'wav' ? (isWav ? bytes : pcmToWav(pcm, { sampleRate: rate })) : pcm,
      contentType: format === 'wav' ? 'audio/wav' : `audio/L16;rate=${rate}`,
      usage: { inputTokens: json.usageMetadata?.promptTokenCount ?? null, outputTokens: json.usageMetadata?.candidatesTokenCount ?? null, characters: input.length },
    };
  }

  /**
   * Speech-to-text (POST /v1/audio/transcriptions, request.audio set by that route): the audio
   * block of the last user message goes to Gemini as inline data with a transcription instruction;
   * the reply is the transcript. Billed by tokens (Gemini reports no duration).
   */
  async _transcribe(apiKey, request, { signal } = {}) {
    const start = Date.now();
    const last = [...request.messages].reverse().find(m => m.role === 'user');
    const blocks = Array.isArray(last?.content) ? last.content : [];
    const audio = blocks.find(b => b.type === 'audio_url' || b.type === 'file');
    if (!audio) throw Object.assign(new Error('Gemini: no audio block (audio_url/file) in the last user message'), { status: 400 });
    const dataUrl = audio.type === 'audio_url' ? audio.audio_url.url : audio.file.file_data;
    const match = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl ?? '');
    if (!match) throw Object.assign(new Error('Gemini: the audio must be a data: URL'), { status: 400 });
    const hint = blocks.filter(b => b.type === 'text' && b.text).map(b => b.text).join('\n');
    const language = request.audio?.language ? ` The audio is in "${request.audio.language}".` : '';
    const instruction = `Transcribe this audio verbatim.${language} Answer with the transcript only, no comments.${hint ? `\nContext: ${hint}` : ''}`;
    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({ model: request.llm.model || 'gemini-2.5-flash' });
    const generationConfig = Number.isFinite(request.audio?.temperature) ? { temperature: request.audio.temperature } : undefined;
    const result = await model.generateContent({
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: match[1], data: match[2] } }, { text: instruction }] }],
      ...(generationConfig ? { generationConfig } : {}),
    }, { signal });
    const meta = result.response.usageMetadata ?? {};
    const usage = GeminiAdapter.usageOf(meta);
    // Without a per-modality breakdown the prompt is the audio (plus a short instruction): priced as
    // audio, never as text — an overestimate of a few tokens rather than an audio cost at the text rate.
    if (!Array.isArray(meta.promptTokensDetails) && usage.inputTokens) {
      usage.audioInputTokens = usage.inputTokens;
      usage.inputTokens = 0;
    }
    return {
      message: result.response.text()?.trim() ?? null,
      toolCalls: [],
      stopReason: 'end_turn',
      usage,
      latency: Date.now() - start,
    };
  }

  async send(apiKey, request, { signal, baseUrl } = {}) {
    if (request.audio && typeof request.audio === 'object') return this._transcribe(apiKey, request, { signal });
    const genAI = new GoogleGenerativeAI(apiKey);
    const start = Date.now();

    // Every system message (joined) — Gemini takes them as systemInstruction, not in history
    const systemInstruction = GeminiAdapter.systemText(request.messages);

    const modelParams = {
      model:             request.llm.model || "gemini-2.5-flash",
      systemInstruction
    };

    const generationConfig = {};

    if (request.llm.temperature   !== undefined) generationConfig.temperature     = request.llm.temperature;
    if (request.llm.maxTokens     !== undefined) generationConfig.maxOutputTokens = request.llm.maxTokens;
    if (request.llm.topP          !== undefined) generationConfig.topP            = request.llm.topP;
    if (request.llm.topK          !== undefined) generationConfig.topK            = request.llm.topK;
    if (request.llm.stopSequences?.length)       generationConfig.stopSequences   = request.llm.stopSequences;

    // Structured outputs: JSON mime type (+ responseSchema, Gemini's OpenAPI subset).
    if (request.responseFormat) {
      generationConfig.responseMimeType = 'application/json';
      const schema = request.responseFormat.json_schema?.schema;
      if (schema) generationConfig.responseSchema = GeminiAdapter.toGeminiSchema(schema);
    }

    // Translate OpenAI tools → Gemini functionDeclarations format
    if (request.tools?.length) {
      modelParams.tools = [{
        functionDeclarations: request.tools.map(t => ({
          name:        t.function.name,
          description: t.function.description,
          parameters:  t.function.parameters
        }))
      }];

      // Translate OpenAI tool_choice → Gemini functionCallingConfig
      const tc = request.tool_choice;
      if (tc && typeof tc === 'object' && tc.function?.name) {
        modelParams.toolConfig = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [tc.function.name] } };
      } else if (tc === 'none') {
        modelParams.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
      } else if (tc === 'required') {
        modelParams.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
      } else {
        modelParams.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
      }
    }

    // baseUrl: the key's own endpoint (proxy / regional); the SDK appends /{apiVersion}/models/….
    const model = genAI.getGenerativeModel({ ...modelParams, generationConfig }, baseUrl ? { baseUrl } : undefined);

    // Every non-system message in Gemini's shape (tool results as functionResponse, consecutive
    // ones in a single turn); the last turn is sent, the rest is history.
    const contents  = this._toGeminiContents(request.messages.filter(m => m.role !== 'system'));
    const history   = contents.slice(0, -1);
    const lastParts = contents.length ? contents[contents.length - 1].parts : [{ text: '' }];

    // ── Call Gemini ───────────────────────────────────────────────────────────
    const chat     = model.startChat({ history });
    const result   = await chat.sendMessage(lastParts, { signal });
    const response = await result.response;

    const usage = GeminiAdapter.usageOf(response.usageMetadata);
    const finish = response.candidates?.[0]?.finishReason;

    const functionCalls = response.functionCalls?.() || [];

    if (functionCalls.length > 0) {
      return {
        message:   null,
        toolCalls: functionCalls.map((fc, i) => ({
          id:    'gemini-' + Date.now() + '-' + i,
          name:  fc.name,
          input: fc.args
        })),
        stopReason: "tool_use",
        usage,
        latency: Date.now() - start
      };
    }

    const stopReason = GeminiAdapter.stopReasonOf(finish);
    let message = null;
    try { message = response.text(); } catch { message = null; } // blocked by safety → no text
    return {
      message,
      toolCalls:  [],
      stopReason,
      usage,
      latency: Date.now() - start
    };
  }

  /** All system messages' text, joined (string or text-block content). */
  static systemText(messages = []) {
    return messages.filter(m => m.role === 'system').map(m => (typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content) ? m.content.filter(b => b?.type === 'text').map(b => b.text).join('\n') : '')).filter(Boolean).join('\n\n');
  }

  /**
   * Gemini usage → normalized usage. cachedContentTokenCount is a subset of promptTokenCount (fresh
   * input = prompt − cached, priced at cacheRead); thoughtsTokenCount (2.5+ thinking) is billed as
   * output but not part of candidatesTokenCount. Audio input (promptTokensDetails modality AUDIO,
   * e.g. a transcription) is priced apart: it goes to audioInputTokens, out of inputTokens — without
   * an `audioInput` price the cost is null, never audio billed at the text rate.
   */
  static usageOf(u = {}) {
    const prompt = u?.promptTokenCount || 0;
    const cached = Math.min(u?.cachedContentTokenCount || 0, prompt);
    const thoughts = u?.thoughtsTokenCount || 0;
    const output = (u?.candidatesTokenCount || 0) + thoughts;
    const audioOf = (details) => (Array.isArray(details) ? details : [])
      .filter(d => String(d?.modality).toUpperCase() === 'AUDIO').reduce((sum, d) => sum + (d.tokenCount || 0), 0);
    const cachedAudio = Math.min(audioOf(u?.cacheTokensDetails), cached);
    const audio = Math.min(Math.max(audioOf(u?.promptTokensDetails) - cachedAudio, 0), prompt - cached);
    return {
      inputTokens: prompt - cached - audio,
      outputTokens: output,
      cacheWriteTokens: 0,
      cacheReadTokens: cached,
      total: u?.totalTokenCount || prompt + output,
      ...(audio ? { audioInputTokens: audio } : {}),
      ...(thoughts ? { reasoningTokens: thoughts } : {}),
    };
  }

  /** Gemini finishReason → gateway stopReason. */
  static stopReasonOf(finish) {
    if (finish === 'MAX_TOKENS') return 'max_tokens';
    if (['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'].includes(finish)) return 'content_filter';
    return 'end_turn';
  }

  /**
   * Non-system OpenAI messages → Gemini contents. A tool result's functionResponse needs the
   * function's NAME (not the call id): it is looked up in the assistant tool_calls before it.
   * Consecutive tool results go in one user turn, as Gemini expects.
   */
  _toGeminiContents(messages) {
    const names = new Map();
    const contents = [];
    for (const m of messages) {
      if (m.role === 'assistant' && Array.isArray(m.tool_calls)) for (const tc of m.tool_calls) names.set(tc.id, tc.function?.name);
      for (const c of this._toGeminiMessage(m, names)) {
        const prev = contents[contents.length - 1];
        const isResponse = c.parts.every(p => p.functionResponse);
        if (isResponse && prev && prev.role === 'user' && prev.parts.every(p => p.functionResponse)) prev.parts.push(...c.parts);
        else contents.push(c);
      }
    }
    return contents;
  }

  // ── Message translation: OpenAI format → Gemini wire format ─────────────────

  /**
   * Translates a single OpenAI-format message to Gemini wire format.
   * Returns an array because some turns expand to multiple parts.
   *
   * OpenAI assistant + tool_calls:
   *   { role: 'assistant', tool_calls: [{ id, type, function: { name, arguments } }] }
   *   → { role: 'model', parts: [{ functionCall: { name, args } }] }
   *
   * OpenAI tool result:
   *   { role: 'tool', tool_call_id, content }
   *   → { role: 'user', parts: [{ functionResponse: { name, response } }] }
   *   Note: Gemini groups tool results by role; consecutive results are merged.
   *
   * Plain user/assistant → pass through with role mapping (assistant → model)
   */
  _toGeminiMessage(m, names = new Map()) {
    // Assistant turn with tool calls → Gemini functionCall format
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      return [{
        role:  'model',
        parts: m.tool_calls.map(tc => ({
          functionCall: {
            name: tc.function.name,
            args: typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments || '{}') : (tc.function.arguments ?? {})
          }
        }))
      }];
    }

    // Tool result → Gemini functionResponse format
    // Gemini identifies it by the function name (from the assistant's tool_calls; the id as last resort)
    if (m.role === 'tool') {
      return [{
        role:  'user',
        parts: [{
          functionResponse: {
            name:     names.get(m.tool_call_id) ?? m.name ?? m.tool_call_id,
            response: {
              content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
            }
          }
        }]
      }];
    }

    // Plain user or assistant → map 'assistant' to Gemini's 'model' role
    return [{
      role:  m.role === 'assistant' ? 'model' : 'user',
      parts: this._toGeminiParts(m)
    }];
  }

  /**
   * Converts an OpenAI-format message's `content` into a Gemini Part[] array.
   * Handles plain string content and content block arrays — including the
   * binary blocks (image_url, file) an attachment produces — translating each
   * into Gemini's inlineData part shape instead of silently dropping them.
   *
   *   string                                                → [{ text: content }]
   *   { type: 'text', text }                                → { text }
   *   { type: 'image_url', image_url: { url: 'data:<mime>;base64,<data>' } }
   *   { type: 'file',      file:      { file_data: 'data:<mime>;base64,<data>' } }
   *                                                          → { inlineData: { mimeType, data } }
   *     (Gemini reads both images and PDFs natively via inlineData.)
   */
  _toGeminiParts(m) {
    if (typeof m.content === 'string') return [{ text: m.content }];
    if (!Array.isArray(m.content)) return [{ text: '' }];

    return m.content.map(b => {
      if (b.type === 'text') return { text: b.text };
      if (b.type === 'image_url') {
        const url = b.image_url?.url ?? '';
        if (/^https?:\/\//i.test(url)) return { fileData: { fileUri: url, mimeType: GeminiAdapter.imageMime(url) } };
        return { inlineData: this._decodeDataUrl(url) };
      }
      if (b.type === 'file')      return { inlineData: this._decodeDataUrl(b.file.file_data) };
      return { text: '' };
    });
  }

  /** Image media type from a URL's extension (Gemini's fileData needs one). */
  static imageMime(url) {
    const ext = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(url)?.[1]?.toLowerCase();
    return { png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', heif: 'image/heif' }[ext] ?? 'image/jpeg';
  }

  /** Splits a `data:<mime>;base64,<data>` URI into Gemini's { mimeType, data } shape. */
  _decodeDataUrl(dataUrl) {
    const match = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl ?? '');
    if (!match) {
      throw Object.assign(new Error(`Gemini: an attachment must be a base64 data URL (or an https image URL), got: ${String(dataUrl).slice(0, 40)}...`), { httpStatus: 400, code: 'INVALID_LLM_REQUEST' });
    }
    return { mimeType: match[1], data: match[2] };
  }
};
GeminiAdapter.API_URL = process.env.BLZ_AI_GEMINI_API_URL || 'https://generativelanguage.googleapis.com/v1beta';
// gemini-2.5-flash(-preview)-tts are rejected for newly created API keys; 3.8 answers audio/wav.
GeminiAdapter.DEFAULT_TTS_MODEL = process.env.BLZ_AI_GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts';

module.exports = GeminiAdapter;
