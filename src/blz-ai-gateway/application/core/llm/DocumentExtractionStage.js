// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const GatewayError = require('../../helper/GatewayError.js');
const log = require('../../helper/Log.js').get('DocumentExtraction');

/**
 * DocumentExtractionStage — turns document attachments (`file` blocks: PDF, .docx, text) into
 * text on the gateway, for any LLM, before Secure Data — so the extracted text is protected and
 * checked by guardrails like any message (a PDF sent as-is is binary: neither sees inside it).
 *
 *   documents:
 *     extract: auto          # auto (default): every document the model can't read natively — a model
 *                            #   declaring the `file` capability reads PDFs (OpenAI, Claude and Gemini
 *                            #   accept only PDF as a native document), anything else is extracted
 *                            # always: every document (Secure Data and guardrails see all of it)
 *                            # off: documents go to the provider as they are
 *     maxBytes: 20971520     # per document (413 DOCUMENT_TOO_LARGE)
 *     maxChars: 200000       # extracted text kept per document (the rest is cut, with a note)
 *
 * The type is the data URI's; a generic one (application/octet-stream, binary/octet-stream, none) is
 * taken from the filename's extension (.md, .log, .yaml… sent by browsers as octet-stream).
 * A `file` block of a type no extractor supports is left alone (the provider decides); an
 * extraction failure → 422 DOCUMENT_EXTRACTION_FAILED. Audio transcription routes are skipped
 * (their `file` is the audio).
 */
const SKIP_ROUTES = new Set(['openai.audio.transcriptions']);
const PDF = 'application/pdf';
const GENERIC = new Set(['', 'application/octet-stream', 'binary/octet-stream', 'application/unknown']);
const BY_EXTENSION = {
    pdf: PDF,
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    txt: 'text/plain', text: 'text/plain', log: 'text/plain', ini: 'text/plain', conf: 'text/plain',
    md: 'text/markdown', markdown: 'text/markdown',
    csv: 'text/csv', tsv: 'text/tab-separated-values',
    html: 'text/html', htm: 'text/html',
    json: 'application/json', ndjson: 'application/x-ndjson',
    xml: 'application/xml', yaml: 'application/yaml', yml: 'application/yaml',
};

module.exports = class DocumentExtractionStage {

    static normalize(raw = {}) {
        const cfg = raw ?? {};
        const extract = cfg.extract ?? 'auto';
        if (!['auto', 'always', 'off'].includes(extract)) throw new Error('[documents] extract must be auto, always or off');
        const maxBytes = cfg.maxBytes ?? 20 * 1024 * 1024;
        const maxChars = cfg.maxChars ?? 200000;
        if (!Number.isInteger(maxBytes) || maxBytes <= 0) throw new Error('[documents] maxBytes must be a positive integer');
        if (!Number.isInteger(maxChars) || maxChars <= 0) throw new Error('[documents] maxChars must be a positive integer');
        return { extract, maxBytes, maxChars };
    }

    /**
     * @param {object} deps
     * @param {object} deps.extractor     - IDocumentExtractor
     * @param {object} [deps.llmProvider] - modelCapabilities(adapterId, model) for `auto`
     * @param {object} [deps.config]      - `documents` block
     */
    constructor({ extractor, llmProvider = null, config = {}, telemetry = null }) {
        this.name = 'documents';
        this._extractor = extractor;
        this._llmProvider = llmProvider;
        this._cfg = DocumentExtractionStage.normalize(config);
        this._telemetry = telemetry;
    }

    _applies(ctx) {
        return this._cfg.extract !== 'off' && !SKIP_ROUTES.has(ctx.route);
    }

    /** True when the call's model reads PDFs natively (auto mode leaves them to it). */
    _readsPdf(ctx) {
        if (this._cfg.extract === 'always') return false;
        const llm = ctx.request?.llm ?? {};
        const caps = this._llmProvider?.modelCapabilities?.(llm.id ?? ctx.adapterId, llm.model ?? ctx.model) ?? null;
        return (caps ?? []).includes('file');
    }

    /** The block's media type; a generic one is resolved from the filename's extension. */
    static mediaType(declared, filename) {
        const t = String(declared ?? '').toLowerCase().split(';')[0].trim();
        if (!GENERIC.has(t)) return t;
        const ext = /\.([a-z0-9]+)$/i.exec(String(filename ?? ''))?.[1]?.toLowerCase();
        return (ext && BY_EXTENSION[ext]) || t;
    }

    async before(ctx) {
        const messages = ctx.request?.messages;
        if (!Array.isArray(messages) || !messages.some(m => Array.isArray(m?.content) && m.content.some(b => b?.type === 'file'))) return;
        if (!this._applies(ctx)) return;
        const readsPdf = this._readsPdf(ctx);
        let extracted = 0;
        const out = [];
        for (const m of messages) {
            if (!Array.isArray(m?.content) || !m.content.some(b => b?.type === 'file')) { out.push(m); continue; }
            const content = [];
            for (const block of m.content) {
                const text = block?.type === 'file' ? await this._extract(block, readsPdf) : null;
                if (text === null) { content.push(block); continue; }
                content.push({ type: 'text', text });
                extracted++;
            }
            out.push({ ...m, content });
        }
        if (!extracted) return;
        ctx.request = { ...ctx.request, messages: out };
        ctx.documentsExtracted = extracted;
        try { this._telemetry?.recordMetric('documents.extracted', extracted, { route: ctx.route }); } catch { /* never breaks */ }
    }

    /** @returns {Promise<string|null>} null = left as it is */
    async _extract(block, readsPdf = false) {
        const match = /^data:([^;,]*)(?:;[^,]*)?;base64,(.*)$/s.exec(block.file?.file_data ?? '');
        if (!match) return null;
        const [, declared, data] = match;
        const filename = block.file?.filename ?? 'document';
        const mediaType = DocumentExtractionStage.mediaType(declared, filename);
        if (readsPdf && mediaType === PDF) return null;
        if (!this._extractor.supports(mediaType)) return null;
        const buffer = Buffer.from(data, 'base64');
        if (buffer.length > this._cfg.maxBytes) throw new GatewayError(413, 'DOCUMENT_TOO_LARGE', `document "${filename}" is larger than ${this._cfg.maxBytes} bytes`);
        let text;
        try {
            text = String(await this._extractor.extract(buffer, mediaType, { filename }) ?? '');
        } catch (err) {
            log.warn(`document extraction failed for "${filename}" (${mediaType}): ${err.message}`);
            throw new GatewayError(422, 'DOCUMENT_EXTRACTION_FAILED', `the text of document "${filename}" could not be extracted`, { cause: err });
        }
        const cut = text.length > this._cfg.maxChars;
        return `[Document: ${filename}]\n${cut ? text.slice(0, this._cfg.maxChars) : text}${cut ? `\n[… truncated at ${this._cfg.maxChars} characters]` : ''}`;
    }
};
