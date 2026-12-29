// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const DocumentExtractionStage = require('./DocumentExtractionStage');
const BuiltinDocumentExtractor = require('../../../infraestructure/output/documents/BuiltinDocumentExtractor');

const fileBlock = (mime, text, filename = 'doc') => ({ type: 'file', file: { filename, file_data: `data:${mime};base64,${Buffer.from(text).toString('base64')}` } });
const ctxOf = (content, llm = { id: 'Self', model: 'llama' }, route = 'openai.chat.completions') => ({ route, request: { llm, messages: [{ role: 'user', content }] } });
const provider = { modelCapabilities: (id) => (id === 'Claude' ? ['vision', 'file'] : null) };

describe('DocumentExtractionStage', () => {
    const stage = new DocumentExtractionStage({ extractor: new BuiltinDocumentExtractor(), llmProvider: provider });

    test('auto: a text document becomes a text block for a model without `file`', async () => {
        const ctx = ctxOf([{ type: 'text', text: 'resume' }, fileBlock('text/plain', 'contrato de ana@x.com', 'c.txt')]);
        await stage.before(ctx);
        expect(ctx.request.messages[0].content).toEqual([{ type: 'text', text: 'resume' }, { type: 'text', text: '[Document: c.txt]\ncontrato de ana@x.com' }]);
        expect(ctx.documentsExtracted).toBe(1);
    });

    test('auto: a model that reads files keeps its PDFs, anything else is extracted; always: everything', async () => {
        const ctx = ctxOf([fileBlock('application/pdf', '%PDF-x', 'a.pdf')], { id: 'Claude', model: 'c' });
        await stage.before(ctx);
        expect(ctx.request.messages[0].content[0].type).toBe('file');
        const txt = ctxOf([fileBlock('text/csv', 'a,b', 'x.csv'), fileBlock('application/json', '{}', 'x.json')], { id: 'Claude', model: 'c' });
        await stage.before(txt);
        expect(txt.request.messages[0].content.map(b => b.type)).toEqual(['text', 'text']);
        const always = new DocumentExtractionStage({ extractor: new BuiltinDocumentExtractor(), llmProvider: provider, config: { extract: 'always' } });
        await expect(always.before(ctx)).rejects.toMatchObject({ code: 'DOCUMENT_EXTRACTION_FAILED' }); // '%PDF-x' isn't a real PDF: always tried
    });

    test('a generic media type is resolved from the filename extension', async () => {
        const ctx = ctxOf([fileBlock('application/octet-stream', '# Título', 'notas.md'), fileBlock('', 'k: v', 'c.yaml'), fileBlock('application/octet-stream', 'bin', 'x.bin')], { id: 'Claude', model: 'c' });
        await stage.before(ctx);
        expect(ctx.request.messages[0].content.map(b => b.type)).toEqual(['text', 'text', 'file']);
        expect(ctx.request.messages[0].content[0].text).toBe('[Document: notas.md]\n# Título');
        expect(DocumentExtractionStage.mediaType('text/plain; charset=utf-8', 'a.pdf')).toBe('text/plain');
        expect(DocumentExtractionStage.mediaType('application/octet-stream', 'A.PDF')).toBe('application/pdf');
    });

    test('unsupported types and audio routes are untouched; limits and failures are typed', async () => {
        const img = ctxOf([fileBlock('image/png', 'png')]);
        await stage.before(img);
        expect(img.request.messages[0].content[0].type).toBe('file');
        const audio = ctxOf([fileBlock('text/plain', 'x')], undefined, 'openai.audio.transcriptions');
        await stage.before(audio);
        expect(audio.request.messages[0].content[0].type).toBe('file');
        const small = new DocumentExtractionStage({ extractor: new BuiltinDocumentExtractor(), config: { maxBytes: 3, maxChars: 2 } });
        await expect(small.before(ctxOf([fileBlock('text/plain', 'too long')]))).rejects.toMatchObject({ httpStatus: 413, code: 'DOCUMENT_TOO_LARGE' });
        const cut = new DocumentExtractionStage({ extractor: new BuiltinDocumentExtractor(), config: { maxChars: 2 } });
        const c = ctxOf([fileBlock('text/plain', 'abcdef')]);
        await cut.before(c);
        expect(c.request.messages[0].content[0].text).toMatch(/ab\n\[… truncated at 2/);
        await expect(stage.before(ctxOf([fileBlock('application/pdf', 'not a pdf')]))).rejects.toMatchObject({ httpStatus: 422, code: 'DOCUMENT_EXTRACTION_FAILED' });
        expect(() => DocumentExtractionStage.normalize({ extract: 'x' })).toThrow();
    });

    test('a real PDF is read with pdf-parse-new', async () => {
        // Minimal one-page PDF with the text "Hola PDF".
        const pdf = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 41>>stream
BT /F1 18 Tf 20 100 Td (Hola PDF) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF`;
        const text = await new BuiltinDocumentExtractor().extract(Buffer.from(pdf), 'application/pdf');
        expect(text).toContain('Hola PDF');
    });
});
