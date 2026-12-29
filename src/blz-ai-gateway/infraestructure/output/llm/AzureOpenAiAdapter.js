// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { AzureOpenAI, toFile } = require('openai');
const OpenAIAdapter = require('./OpenAIAdapter.js');
const { CONTENT_TYPES } = require('./base/Speech.js');
const { transcriptionFormat, transcriptionUsage } = require('./base/WhisperCompatibleAdapter.js');
const { OpenAiRealtimeSession } = require('./realtime/OpenAiRealtimeSession.js');

const SCOPE = 'https://cognitiveservices.azure.com/.default';

/**
 * AzureOpenAiAdapter — Azure OpenAI Service (id "AzureOpenAI"): chat (tools, structured outputs,
 * streaming with tool call deltas, prompt caching — everything OpenAIAdapter does), embeddings,
 * images, speech-to-text and text-to-speech, against the deployments of one Azure resource.
 *
 * Not the OpenAI adapter with another base URL: Azure addresses deployments
 * (`/openai/deployments/{deployment}/…?api-version=`), authenticates with `api-key` or an
 * Entra ID token, and its model names are the deployments the resource has.
 *
 *   llmAdapters:
 *     azureOpenAi:
 *       endpoint: https://my-resource.openai.azure.com     # or $BLZ_AI_AZURE_OPENAI_ENDPOINT
 *       apiVersion: 2024-10-21
 *       auth: apikey                    # apikey (default: the key resolved by the gateway, aiCredentials /
 *                                       # Tenant keys of "AzureOpenAI") | entra
 *       entra: { tenantId, clientId, clientSecret }   # auth: entra — client credentials (msal-node);
 *                                       # the gateway still needs a (dummy) key entry for "AzureOpenAI"
 *       deployments:                    # public model name → deployment; each one becomes model
 *         gpt-4o:   { deployment: prod-gpt4o, capabilities: [vision, tools, json_schema], price: { input: 2.5, output: 10 } }
 *         whisper:  { deployment: whisper, type: audio, price: { audioPerMinute: 0.006 } }
 *         transcribe: { deployment: gpt-4o-transcribe, type: audio, price: { input: 2.5, audioInput: 6, output: 10 } }
 *                                       # STT response_format: json for gpt-… or …transcribe names, verbose_json
 *                                       # (whisper) otherwise; override with `responseFormat`
 *         tts:      { deployment: tts, type: speech, price: { perMillionCharacters: 15 } }
 *         realtime: { deployment: gpt-realtime, type: realtime, price: { input: 4, output: 16, cacheRead: 0.4, audioInput: 32, audioOutput: 64 } }
 *
 * Models are published as `AzureOpenAI/<name>` (a model id belongs to one LLM, and OpenAI's card
 * already has gpt-4o…), so clients ask for `model: "AzureOpenAI/gpt-4o"` — or a virtual model.
 * Retries are the gateway's (maxRetries 0), like every SDK-based adapter.
 */
module.exports = class AzureOpenAiAdapter extends OpenAIAdapter {

    constructor({ endpoint, apiVersion = '2024-10-21', realtimeApiVersion = '2025-04-01-preview', deployments = {}, auth = 'apikey', entra = null, tokenProvider = null } = {}) {
        super();
        this._realtimeApiVersion = realtimeApiVersion;
        if (!endpoint) throw new Error('[AzureOpenAiAdapter] endpoint is required');
        if (!deployments || typeof deployments !== 'object' || !Object.keys(deployments).length) throw new Error('[AzureOpenAiAdapter] at least one deployment is required');
        if (!['apikey', 'entra'].includes(auth)) throw new Error('[AzureOpenAiAdapter] auth must be apikey or entra');
        this._endpoint = endpoint.replace(/\/+$/, '');
        this._apiVersion = apiVersion;
        this._deployments = Object.fromEntries(Object.entries(deployments).map(([name, d]) => [name, typeof d === 'string' ? { deployment: d } : { ...d }]));
        for (const [name, d] of Object.entries(this._deployments)) {
            if (!d.deployment) throw new Error(`[AzureOpenAiAdapter] deployments.${name}.deployment is required`);
        }
        this._auth = auth;
        this._tokenProvider = tokenProvider ?? (auth === 'entra' ? AzureOpenAiAdapter.entraTokenProvider(entra) : null);
    }

    get id() { return 'AzureOpenAI'; }

    get card() {
        return {
            id: this.id,
            domain: 'general',
            name: 'Azure OpenAI',
            description: 'OpenAI models deployed in an Azure OpenAI resource (deployments configured in llmAdapters.azureOpenAi).',
            provider: { organization: 'Microsoft Azure', url: 'https://azure.microsoft.com/products/ai-services/openai-service' },
            pricing: { type: 'paid', plan: 'pay-as-you-go' },
            models: Object.entries(this._deployments).map(([name, d], i) => ({
                id: `${this.id}/${name}`,
                name: d.name ?? `${name} (Azure)`,
                type: d.type ?? 'chat',
                ...(d.capabilities ? { capabilities: d.capabilities } : {}),
                ...(d.price ? { price: d.price } : {}),
                ...(d.regions ? { regions: d.regions } : {}),
                ...(i === 0 ? { default: true } : {}),
                description: `Azure deployment "${d.deployment}".`,
            })),
        };
    }

    _client(apiKey) {
        return new AzureOpenAI({
            endpoint: this._endpoint,
            apiVersion: this._apiVersion,
            maxRetries: 0,
            ...(this._tokenProvider ? { azureADTokenProvider: this._tokenProvider } : { apiKey }),
        });
    }

    /** Public model name (with or without the AzureOpenAI/ prefix) → deployment. */
    _model(model) {
        const name = String(model ?? '').startsWith(`${this.id}/`) ? model.slice(this.id.length + 1) : model;
        const d = this._deployments[name];
        if (!d) throw Object.assign(new Error(`AzureOpenAI has no deployment for model "${model}"`), { status: 404 });
        return d.deployment;
    }

    async send(apiKey, request, opts = {}) {
        if (request.audio && typeof request.audio === 'object') return this._transcribe(apiKey, request, opts);
        return super.send(apiKey, request, opts);
    }

    /** Speech-to-text on an Azure whisper / gpt-4o-transcribe deployment (POST /v1/audio/transcriptions). */
    async _transcribe(apiKey, request, { signal } = {}) {
        const start = Date.now();
        const last = [...request.messages].reverse().find(m => m.role === 'user');
        const blocks = Array.isArray(last?.content) ? last.content : [];
        const audio = blocks.find(b => b.type === 'audio_url' || b.type === 'file');
        if (!audio) throw Object.assign(new Error('AzureOpenAI: no audio block (audio_url/file) in the last user message'), { status: 400 });
        const dataUrl = audio.type === 'audio_url' ? audio.audio_url.url : audio.file.file_data;
        const match = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl ?? '');
        if (!match) throw Object.assign(new Error('AzureOpenAI: the audio must be a data: URL'), { status: 400 });
        const file = await toFile(Buffer.from(match[2], 'base64'), audio.file?.filename || `audio.${match[1].split('/')[1] || 'wav'}`, { type: match[1] });
        const deployment = this._model(request.llm.model);
        const name = String(request.llm.model ?? '').replace(`${this.id}/`, '');
        const format = this._deployments[name]?.responseFormat ?? transcriptionFormat(name, deployment);
        const params = { file, model: deployment, response_format: format };
        const prompt = blocks.filter(b => b.type === 'text' && b.text).map(b => b.text).join('\n');
        if (prompt) params.prompt = prompt;
        if (request.audio.language) params.language = String(request.audio.language);
        if (Number.isFinite(request.audio.temperature)) params.temperature = request.audio.temperature;
        const body = await this._client(apiKey).audio.transcriptions.create(params, { signal });
        return {
            message: body.text ?? null,
            toolCalls: [],
            stopReason: 'end_turn',
            usage: transcriptionUsage(body),
            latency: Date.now() - start,
        };
    }

    /** Text-to-speech on an Azure tts deployment (POST /v1/audio/speech). */
    async speak(apiKey, { model, input, voice, responseFormat, speed, instructions }, { signal } = {}) {
        const format = responseFormat || 'mp3';
        const params = { model: this._model(model), input, voice: voice || 'alloy', response_format: format };
        if (Number.isFinite(speed)) params.speed = speed;
        if (instructions) params.instructions = instructions;
        const response = await this._client(apiKey).audio.speech.create(params, { signal });
        return { buffer: Buffer.from(await response.arrayBuffer()), contentType: CONTENT_TYPES[format] ?? 'application/octet-stream', usage: { characters: input.length } };
    }

    /** Realtime voice on an Azure gpt-realtime deployment (wss …/openai/realtime?api-version&deployment). */
    async openRealtime(apiKey, options, { signal } = {}) {
        const deployment = this._model(options.model);
        const host = this._endpoint.replace(/^http/, 'ws');
        const apiVersion = this._realtimeApiVersion;
        const headers = this._tokenProvider ? { Authorization: `Bearer ${await this._tokenProvider()}` } : { 'api-key': apiKey };
        return OpenAiRealtimeSession.open({
            url: `${host}/openai/realtime?api-version=${encodeURIComponent(apiVersion)}&deployment=${encodeURIComponent(deployment)}`,
            headers, options: { ...options, model: deployment }, signal,
        });
    }

    /** Entra ID client credentials (msal-node, already a dependency) → bearer for Cognitive Services. */
    static entraTokenProvider(entra) {
        if (!entra?.tenantId || !entra?.clientId || !entra?.clientSecret) throw new Error('[AzureOpenAiAdapter] auth entra needs entra.tenantId, entra.clientId and entra.clientSecret');
        const { ConfidentialClientApplication } = require('@azure/msal-node');
        const app = new ConfidentialClientApplication({ auth: { clientId: entra.clientId, authority: `https://login.microsoftonline.com/${entra.tenantId}`, clientSecret: entra.clientSecret } });
        return async () => {
            const result = await app.acquireTokenByClientCredential({ scopes: [SCOPE] }); // msal caches until expiry
            if (!result?.accessToken) throw Object.assign(new Error('Entra ID returned no token for Azure OpenAI'), { status: 401 });
            return result.accessToken;
        };
    }
};
