// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * BuiltinDocumentExtractor — IDocumentExtractor with the libraries the package already ships:
 * PDF (pdf-parse-new, the maintained fork — not pdf-parse 1.1.4), Word .docx (mammoth, to
 * markdown) and text formats (UTF-8). Loaded lazily: nothing is required until a document arrives.
 *
 * Port contract (custom extractors via factory.register('documentExtractor', …)):
 *   supports(mediaType) → boolean
 *   extract(buffer, mediaType, { filename }) → Promise<string>
 */
const TEXT = /^(text\/[\w.+-]+|application\/(json|xml|x-yaml|yaml|csv|x-ndjson))$/;
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PDF = 'application/pdf';

module.exports = class BuiltinDocumentExtractor {

    get name() { return 'builtin'; }

    supports(mediaType) {
        const t = String(mediaType ?? '').toLowerCase().split(';')[0].trim();
        return t === PDF || t === DOCX || TEXT.test(t);
    }

    async extract(buffer, mediaType) {
        const t = String(mediaType ?? '').toLowerCase().split(';')[0].trim();
        if (t === PDF) return (await require('pdf-parse-new')(buffer)).text ?? '';
        if (t === DOCX) return (await require('mammoth').convertToMarkdown({ buffer })).value ?? '';
        if (TEXT.test(t)) return buffer.toString('utf8');
        throw new Error(`unsupported document type "${mediaType}"`);
    }
};
