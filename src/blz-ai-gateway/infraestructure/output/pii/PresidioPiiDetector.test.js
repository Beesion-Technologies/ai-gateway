// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const PresidioPiiDetector = require('./PresidioPiiDetector');
const PiiFilterChain = require('./PiiFilterChain');

const presidioResponse = [
    { entity_type: 'PERSON', start: 9, end: 19, score: 0.85 },
    { entity_type: 'IBAN_CODE', start: 0, end: 4, score: 0.9 },
    { entity_type: 'DATE_TIME', start: 0, end: 2, score: 0.9 },
];

describe('PresidioPiiDetector', () => {
    test('posts one request per served language, maps entity types and drops unknown ones', async () => {
        const httpClient = { post: jest.fn(async () => ({ data: presidioResponse })) };
        const detector = new PresidioPiiDetector({ name: 'presidio', analyzerUrl: 'http://localhost:5002/analyze', languages: ['es', 'pt'], httpClient });

        const result = await detector.analyze('Llamar a Juan Pérez', { languages: ['es', 'pt', 'en'] });

        expect(httpClient.post).toHaveBeenCalledTimes(2);
        expect(httpClient.post).toHaveBeenCalledWith('http://localhost:5002/analyze', { text: 'Llamar a Juan Pérez', language: 'es' }, { timeout: 2000 });
        expect(result.filter(d => d.language === 'es')).toEqual([
            { entity: 'PERSON', start: 9, end: 19, score: 0.85, filter: 'presidio', language: 'es' },
            { entity: 'IBAN', start: 0, end: 4, score: 0.9, filter: 'presidio', language: 'es' },
        ]);
    });

    test('only analyzes the requested languages it serves', async () => {
        const httpClient = { post: jest.fn(async () => ({ data: [] })) };
        const detector = new PresidioPiiDetector({ name: 'p', analyzerUrl: 'u', languages: ['es', 'pt', 'en'], httpClient });
        await detector.analyze('x', { languages: ['pt'] });
        expect(httpClient.post.mock.calls.map(c => c[1].language)).toEqual(['pt']);
    });

    test('sends allowList as anchored, escaped regexes (whole word, case-insensitive on Presidio)', async () => {
        const httpClient = { post: jest.fn(async () => ({ data: [] })) };
        const detector = new PresidioPiiDetector({ name: 'p', analyzerUrl: 'u', languages: ['es'], allowList: ['Pedile', 'Cerrá', 'a.b'], httpClient });
        await detector.analyze('Pedile a Juan');
        expect(httpClient.post).toHaveBeenCalledWith('u',
            { text: 'Pedile a Juan', language: 'es', allow_list: ['^Pedile$', '^Cerrá$', '^a\\.b$'], allow_list_match: 'regex' }, { timeout: 2000 });
        const anchored = new RegExp(httpClient.post.mock.calls[0][1].allow_list[2], 'i');
        expect(anchored.test('a.b')).toBe(true);
        expect(anchored.test('axb')).toBe(false);
    });

    test('throws when Presidio does not answer', async () => {
        const httpClient = { post: jest.fn(async () => { throw new Error('timeout of 2000ms exceeded'); }) };
        const detector = new PresidioPiiDetector({ name: 'p', analyzerUrl: 'u', languages: ['es'], httpClient });
        await expect(detector.analyze('x')).rejects.toThrow('timeout');
    });

    test('requires analyzerUrl and languages', () => {
        expect(() => new PresidioPiiDetector({ name: 'p', languages: ['es'] })).toThrow('analyzerUrl is required');
        expect(() => new PresidioPiiDetector({ name: 'p', analyzerUrl: 'u' })).toThrow('languages is required');
    });
});

describe('PiiFilterChain', () => {
    const filter = (name, detections, { fail = false } = {}) => ({
        name,
        analyze: jest.fn(async () => { if (fail) throw new Error('down'); return detections; }),
    });

    test('runs only the filters serving the requested languages, in parallel, and unions results', async () => {
        const regex = filter('regex', [{ entity: 'EMAIL_ADDRESS', start: 0, end: 3 }]);
        const es = filter('presidio-es', [{ entity: 'PERSON', start: 5, end: 9 }]);
        const pt = filter('presidio-pt', [{ entity: 'PERSON', start: 5, end: 9 }]);
        const chain = new PiiFilterChain([{ filter: regex }, { filter: es, languages: ['es'] }, { filter: pt, languages: ['pt'] }]);

        const result = await chain.run('text', { languages: ['es'] });

        expect(pt.analyze).not.toHaveBeenCalled();
        expect(result.ran).toEqual(['regex', 'presidio-es']);
        expect(result.detections).toHaveLength(2);
    });

    test('drops detections outside a filter\'s `entities`', async () => {
        const p = filter('p', [{ entity: 'PERSON', start: 0, end: 1 }, { entity: 'EMAIL_ADDRESS', start: 2, end: 3 }]);
        const chain = new PiiFilterChain([{ filter: p, entities: ['PERSON'] }]);
        expect((await chain.run('t')).detections.map(d => d.entity)).toEqual(['PERSON']);
    });

    test('reports failures with their required flag and keeps the other results', async () => {
        const chain = new PiiFilterChain([
            { filter: filter('regex', [{ entity: 'IBAN', start: 0, end: 1 }]) },
            { filter: filter('presidio-es', [], { fail: true }), required: false },
        ]);
        const result = await chain.run('t');
        expect(result.failures).toEqual([{ filter: 'presidio-es', required: false, error: 'down' }]);
        expect(result.detections).toHaveLength(1);
    });

    test('one multi-language filter (option A) equals one filter per language (option B) — caso de prueba 21', async () => {
        const httpFor = () => ({ post: jest.fn(async (url, { language }) => ({ data: [{ entity_type: 'PERSON', start: 0, end: 4, score: 0.9, lang: language }] })) });
        const a = new PiiFilterChain([{ filter: new PresidioPiiDetector({ name: 'p', analyzerUrl: 'u', languages: ['es', 'pt'], httpClient: httpFor() }), languages: ['es', 'pt'] }]);
        const b = new PiiFilterChain(['es', 'pt'].map(l => ({ filter: new PresidioPiiDetector({ name: `p-${l}`, analyzerUrl: 'u', languages: [l], httpClient: httpFor() }), languages: [l] })));

        const strip = (r) => r.detections.map(({ entity, start, end, language }) => ({ entity, start, end, language }));
        expect(strip(await a.run('João', { languages: ['es', 'pt'] }))).toEqual(strip(await b.run('João', { languages: ['es', 'pt'] })));
    });
});
