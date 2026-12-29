// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// a real PDF and a real .docx (built here with jszip,
// mammoth's own dependency, resolved through it: not a dependency of this package) sent to a
// model with the `file` capability and to one without it.
const JSZip = require(require.resolve('jszip', { paths: [require.resolve('mammoth')] }));
const DocumentExtractionStage = require('./DocumentExtractionStage');
const BuiltinDocumentExtractor = require('../../../infraestructure/output/documents/BuiltinDocumentExtractor');

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

async function docx(paragraphs) {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
    zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
    const body = paragraphs.map(t => `<w:p><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`).join('');
    zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`);
    return zip.generateAsync({ type: 'nodebuffer' });
}

const PDF = Buffer.from(`%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 41>>stream
BT /F1 18 Tf 20 100 Td (Hola PDF) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF`);

const block = (mime, buffer, filename) => ({ type: 'file', file: { filename, file_data: `data:${mime};base64,${buffer.toString('base64')}` } });
const provider = { modelCapabilities: (id) => (id === 'Claude' ? ['vision', 'file'] : ['vision']) };
const ctxOf = (content, llm) => ({ route: 'openai.chat.completions', request: { llm, messages: [{ role: 'user', content }] } });

describe('Documentos', () => {
    const stage = new DocumentExtractionStage({ extractor: new BuiltinDocumentExtractor(), llmProvider: provider });
    let word;
    beforeAll(async () => { word = await docx(['Contrato de servicio', 'Cliente: Ana Pérez']); });

    test('Documentos: model with `file` → the PDF goes native, the .docx is extracted (text, order kept)', async () => {
        const ctx = ctxOf([{ type: 'text', text: 'resumí' }, block('application/pdf', PDF, 'a.pdf'), block(DOCX, word, 'c.docx')], { id: 'Claude', model: 'c' });
        await stage.before(ctx);
        const [text, pdf, doc] = ctx.request.messages[0].content;
        expect(text).toEqual({ type: 'text', text: 'resumí' });
        expect(pdf.type).toBe('file');
        expect(pdf.file.filename).toBe('a.pdf');
        expect(doc.type).toBe('text');
        expect(doc.text).toMatch(/^\[Document: c\.docx\]\n/);
        expect(doc.text).toContain('Contrato de servicio');
        expect(doc.text).toContain('Cliente: Ana Pérez');
        expect(ctx.documentsExtracted).toBe(1);
    });

    test('Documentos: model without `file` → both extracted; a .docx sent as octet-stream is recognised by its name', async () => {
        const ctx = ctxOf([block('application/pdf', PDF, 'a.pdf'), block('application/octet-stream', word, 'c.docx')], { id: 'OpenAI', model: 'gpt-4o-mini' });
        await stage.before(ctx);
        const [pdf, doc] = ctx.request.messages[0].content;
        expect(pdf).toMatchObject({ type: 'text', text: expect.stringContaining('Hola PDF') });
        expect(doc).toMatchObject({ type: 'text', text: expect.stringContaining('Cliente: Ana Pérez') });
        expect(ctx.documentsExtracted).toBe(2);
    });

    test('Documentos: a broken .docx is a typed 422, not a provider error', async () => {
        const ctx = ctxOf([block(DOCX, Buffer.from('not a zip'), 'roto.docx')], { id: 'OpenAI', model: 'gpt-4o-mini' });
        await expect(stage.before(ctx)).rejects.toMatchObject({ httpStatus: 422, code: 'DOCUMENT_EXTRACTION_FAILED' });
    });
});
