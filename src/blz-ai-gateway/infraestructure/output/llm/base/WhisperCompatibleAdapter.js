// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const axios    = require('axios');
const FormData = require('form-data');
const { openAiCompatibleSpeak } = require('./Speech.js');

/**
 * WhisperCompatibleAdapter — Base adapter for any speech-to-text service that
 * speaks the faster-whisper-server / OpenAI Audio protocol: multipart
 * `POST {serviceUrl}/v1/audio/transcriptions`.
 *
 * REQUEST:
 *   The audio to transcribe is read from the last user message's content
 *   array, as either:
 *     { type: 'audio_url', audio_url: { url: 'data:<mime>;base64,<data>' } }
 *   or the generic binary-attachment block already used by other adapters:
 *     { type: 'file', file: { file_data: 'data:<mime>;base64,<data>', filename? } }
 *   (same `data:<mime>;base64,<data>` convention as ClaudeAdapter/GeminiAdapter's
 *   image_url/file blocks.)
 *
 *   llm.model — passed through as the `model` form field (server ignores it
 *   if it only serves one model). Defaults to `this.model`.
 *
 * RESPONSE (LlmProvider normalized format):
 *   message:    the transcript
 *   toolCalls:  []
 *   stopReason: "end_turn"
 *   usage:      { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0,
 *                 cacheReadTokens: 0, total: 0, audioDurationSeconds }
 *   latency:    number
 *
 *   Transcription has no token-based billing concept (unlike chat
 *   completions), so all four token fields are always 0. The one real
 *   consumption signal reported is audio duration, surfaced as the
 *   non-standard `usage.audioDurationSeconds` field (LlmProvider's output
 *   schema allows additional properties).
 *
 * AUTHENTICATION:
 *   The `apiKey` passed into `send()` is forwarded, when present, as
 *   `Authorization: Bearer <apiKey>`. Deployments whose backing service has
 *   no auth can simply omit the credential.
 *
 * EXTENDING:
 *   Create one subclass per deployed service in its own file:
 *
 *   const { WhisperCompatibleAdapter } = require('@beesionllc/ai-gateway');
 *   const path = require('path');
 *   const { loadCard } = require('@beesionllc/ai-gateway').CardLoader;
 *
 *   module.exports = class WhisperAdapter extends WhisperCompatibleAdapter {
 *     constructor(serviceUrl) {
 *       super(serviceUrl
 *         || process.env.BLZ_AI_LLM_WHISPER_SERVICE_URL
 *         || 'http://faster-whisper-server:8000');
 *     }
 *     get id()    { return 'Whisper'; }
 *     get model() { return 'Systran/faster-whisper-small'; }
 *     get card()  { return loadCard(path.join(__dirname, 'WhisperAdapter.card.yaml')); }
 *   };
 *
 * SERVICE URL RESOLUTION:
 *   Each subclass resolves its own default/env-var chain and passes the
 *   final value to `super(serviceUrl)` — this base class stores it as-is.
 */
/**
 * The response_format to ask for. `verbose_json` carries the audio duration (whisper bills per
 * minute), but OpenAI's gpt-4o(-mini)-transcribe models only accept json|text (400 otherwise) and
 * report token usage instead. Any name given (model id, Azure deployment) that looks like one of
 * those → json.
 */
function transcriptionFormat(...names) {
  return names.some(n => /(^|\/)gpt-|transcribe/i.test(String(n ?? ''))) ? 'json' : 'verbose_json';
}

/**
 * Normalized usage of a transcription body: the duration (verbose_json) and/or the token usage of
 * the token-billed models (`usage: { type: 'tokens', input_tokens, input_token_details:
 * { text_tokens, audio_tokens }, output_tokens }` — priced with audioInput/input/output).
 */
function transcriptionUsage(body) {
  const u = body?.usage?.type === 'tokens' ? body.usage : null;
  const audio = Number(u?.input_token_details?.audio_tokens ?? (u && !u.input_token_details ? u.input_tokens : 0)) || 0;
  const text = Number(u?.input_token_details?.text_tokens ?? 0) || 0;
  const output = Number(u?.output_tokens ?? 0) || 0;
  return {
    inputTokens:      text,
    outputTokens:     output,
    cacheWriteTokens: 0,
    cacheReadTokens:  0,
    total:            text + audio + output,
    audioDurationSeconds: Number.isFinite(body?.duration) ? body.duration : (Number.isFinite(body?.usage?.seconds) ? body.usage.seconds : null),
    ...(audio ? { audioInputTokens: audio } : {}),
  };
}

class WhisperCompatibleAdapter {

  constructor(serviceUrl) {
    this.serviceUrl = serviceUrl;
  }

  get id()    { return 'WhisperCompatible'; }
  get model() { return 'default'; }
  // Base class has no card of its own — its __dirname is base/, not a
  // subclass's directory. Each concrete subclass overrides this with its own
  // `path.join(__dirname, '<AdapterName>.card.yaml')`.
  get card()  { return null; }

  /**
   * Text-to-speech (POST /v1/audio/speech) on the same OpenAI-protocol service — OpenAI's
   * cloud for OpenAiAudio, or any compatible server. See base/Speech.js for the contract.
   */
  async speak(apiKey, { model, input, voice, responseFormat, speed, instructions }, { signal } = {}) {
    return openAiCompatibleSpeak({ apiKey, baseURL: `${this.serviceUrl}/v1`, model: model || this.model, input, voice, responseFormat, speed, instructions, signal });
  }

  /**
   * Transcribes the audio attached to the last user message.
   *
   * @param {string} apiKey  - Optional bearer token for a proxied/authenticated deployment.
   * @param {object} request - LlmProvider normalized request (OpenAI format).
   * @returns {Promise<object>} LlmProvider normalized response.
   */
  async send(apiKey, request, { signal } = {}) {
    const start = Date.now();

    const lastUserMessage = [...request.messages].reverse().find(m => m.role === 'user');
    if (!lastUserMessage) {
      throw new Error(`${this.id}: No user message found in request.`);
    }

    const blocks = Array.isArray(lastUserMessage.content) ? lastUserMessage.content : [];
    const audioBlock = blocks.find(b => b.type === 'audio_url' || b.type === 'file');
    if (!audioBlock) {
      throw new Error(`${this.id}: No audio content block (audio_url/file) found in the last user message.`);
    }

    const dataUrl = audioBlock.type === 'audio_url'
      ? audioBlock.audio_url.url
      : audioBlock.file.file_data;
    const { mediaType, data } = this._decodeDataUrl(dataUrl);
    const buffer   = Buffer.from(data, 'base64');
    const filename = audioBlock.file?.filename || `audio.${mediaType.split('/')[1] || 'wav'}`;

    const form = new FormData();
    form.append('file', buffer, { filename, contentType: mediaType });
    const model = request.llm.model || this.model;
    form.append('model', model);
    form.append('response_format', transcriptionFormat(model));
    // Optional hints: text blocks of the same message are the prompt (so Secure Data
    // protects it like any text), request.audio carries language/temperature.
    const prompt = blocks.filter(b => b.type === 'text' && b.text).map(b => b.text).join('\n');
    if (prompt) form.append('prompt', prompt);
    if (request.audio?.language) form.append('language', String(request.audio.language));
    if (Number.isFinite(request.audio?.temperature)) form.append('temperature', String(request.audio.temperature));

    const headers = { ...form.getHeaders() };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    let response;
    try {
      response = await axios.post(`${this.serviceUrl}/v1/audio/transcriptions`, form, { headers, signal });
    } catch (err) {
      if (err.response) {
        const httpError = new Error(`${this.id}: service returned ${err.response.status}: ${JSON.stringify(err.response.data)}`);
        httpError.status = err.response.status;
        throw httpError;
      }
      throw err;
    }

    const body = response.data;

    return {
      message:    body.text ?? null,
      toolCalls:  [],
      stopReason: "end_turn",
      usage: transcriptionUsage(body),
      latency: Date.now() - start
    };
  }

  /** Splits a `data:<mime>;base64,<data>` URI into its media type and raw base64 payload. */
  _decodeDataUrl(dataUrl) {
    const match = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl);
    if (!match) {
      throw new Error(`${this.id}: expected a base64 data URL, got: ${dataUrl.slice(0, 40)}...`);
    }
    return { mediaType: match[1], data: match[2] };
  }
}

module.exports = { WhisperCompatibleAdapter, transcriptionFormat, transcriptionUsage };
