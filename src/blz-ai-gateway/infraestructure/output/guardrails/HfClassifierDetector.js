// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IContentDetector = require('../../../application/ports/security/IContentDetector.js');

/**
 * HfClassifierDetector (`type: hf-classifier`) — any Hugging Face sequence-
 * classification model served by Text Embeddings Inference (TEI, Apache 2.0),
 * POST {url}/predict. TEI answers every label with its softmax probability:
 *   {"inputs": "…"} → [{ "label": "INJECTION", "score": 0.99 }, { "label": "SAFE", "score": 0.01 }]
 * `labels` maps the model's labels to guardrail categories; the others (SAFE…) are ignored.
 *
 *   detectors:
 *     - name: injection-model
 *       type: hf-classifier
 *       url: tei-prompt-injection          # a URL, or a name in security.contentDetectionEndpoints
 *       labels: { INJECTION: prompt_injection }
 *       # apiKey: $TEI_API_KEY             # when TEI runs with --api-key
 *
 * Verified with ghcr.io/huggingface/text-embeddings-inference:cpu-1.9 serving
 * protectai/deberta-v3-base-prompt-injection-v2 (labels SAFE / INJECTION).
 * Models accept a bounded input (512 tokens for that one): long texts are cut into
 * overlapping chunks, classified in batches, and each finding carries its chunk's span.
 * Cost on CPU (measured, TEI cpu-1.9): ~0.45 s per 1 500-character chunk — for model
 * detectors prefer `inspectHistory: false` (only the new turn) or a GPU TEI.
 */
module.exports = class HfClassifierDetector extends IContentDetector {

    constructor({ name = 'hf-classifier', url, labels, apiKey = null, timeoutMs = 10000, maxChars = 1500, overlapChars = 200, batchSize = 8, http } = {}) {
        super();
        if (!url) throw new Error(`[HfClassifierDetector] detector "${name}": url is required`);
        if (!labels || typeof labels !== 'object' || !Object.keys(labels).length) throw new Error(`[HfClassifierDetector] detector "${name}": labels (model label → category) are required`);
        this._name = name;
        this._url = `${url.replace(/\/+$/, '').replace(/\/predict$/, '')}/predict`;
        this._labels = labels;
        this._headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
        this._timeoutMs = timeoutMs;
        this._maxChars = maxChars;
        this._overlap = Math.min(overlapChars, Math.floor(maxChars / 2));
        this._batchSize = batchSize;
        this._http = http ?? require('axios');
    }

    get name() { return this._name; }

    /** [start, end) windows covering the text, overlapping so a phrase cut in two is still seen whole once. */
    _chunks(text) {
        if (text.length <= this._maxChars) return [[0, text.length]];
        const chunks = [];
        for (let start = 0; start < text.length; start += this._maxChars - this._overlap) {
            chunks.push([start, Math.min(text.length, start + this._maxChars)]);
            if (start + this._maxChars >= text.length) break;
        }
        return chunks;
    }

    async analyze(text) {
        if (typeof text !== 'string' || !text.trim()) return [];
        const chunks = this._chunks(text);
        const best = new Map(); // category → { score, span }
        for (let i = 0; i < chunks.length; i += this._batchSize) {
            const batch = chunks.slice(i, i + this._batchSize);
            const { data } = await this._http.post(this._url,
                { inputs: batch.map(([s, e]) => [text.slice(s, e)]), truncate: true },
                { headers: this._headers, timeout: this._timeoutMs });
            if (!Array.isArray(data) || data.length !== batch.length) throw new Error(`[HfClassifierDetector] unexpected /predict response from "${this._name}"`);
            data.forEach((predictions, j) => {
                for (const p of predictions ?? []) {
                    const category = this._labels[p.label];
                    if (!category || typeof p.score !== 'number') continue;
                    const prev = best.get(category);
                    if (!prev || p.score > prev.score) best.set(category, { score: p.score, span: batch[j] });
                }
            });
        }
        return [...best].map(([category, { score, span }]) => ({ category, score, span: [...span] }));
    }
};
