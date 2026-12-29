// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const SecureDataGuard = require('./SecureDataGuard');
const SecurityPolicy = require('../helper/secureData/SecurityPolicy');
const AesCipher = require('../helper/AesCipher');
const PiiFilterChain = require('../../infraestructure/output/pii/PiiFilterChain');
const RegexPiiDetector = require('../../infraestructure/output/pii/RegexPiiDetector');
const BuiltinSurrogateGenerator = require('../../infraestructure/output/pii/surrogate/BuiltinSurrogateGenerator');
const MemorySecureDataVaultRepository = require('../../infraestructure/output/repository/secureDataVault/MemorySecureDataVaultRepository');
const MemoryTraceRepository = require('../../infraestructure/output/repository/trace/MemoryTraceRepository');

const SECRET = 'test-secret';

/** Stand-in for one Presidio per language: recognizes a fixed list of names. */
class FakeNerFilter {
    constructor(name, language, names, { fail = false } = {}) {
        Object.assign(this, { _name: name, language, names, fail });
        this.analyze = jest.fn(async (text) => {
            if (this.fail) throw new Error('ECONNREFUSED');
            return this.names.flatMap(n => {
                const start = text.indexOf(n);
                return start === -1 ? [] : [{ entity: 'PERSON', start, end: start + n.length, score: 0.85, filter: this._name, language }];
            });
        });
    }
    get name() { return this._name; }
}

const baseRules = {
    input: [
        { entity: 'CREDIT_CARD', action: 'BLOCK', threshold: 0.85 },
        { entity: 'API_KEY', action: 'BLOCK', threshold: 0.8 },
        { entity: 'EMAIL_ADDRESS', action: 'ANONYMIZE', threshold: 0.7 },
        { entity: 'IP_ADDRESS', action: 'ANONYMIZE', threshold: 0.7 },
        { entity: 'GOV_ID', action: 'MASK', threshold: 0.8 },
    ],
    output: [
        { entity: 'API_KEY', action: 'MASK', threshold: 0.8 },
        { entity: 'SECRET', action: 'BLOCK', threshold: 0.8 },
    ],
};

function buildGuard({ rules = baseRules, policy: extra = {}, ner = [], nerFailing = false, required = true } = {}) {
    const nerFilters = ner.map(([lang, names]) => new FakeNerFilter(`presidio-${lang}`, lang, names, { fail: nerFailing }));
    const policy = SecurityPolicy.from({
        filters: [
            { name: 'regex', type: 'regex' },
            ...nerFilters.map(f => ({ name: f.name, type: 'presidio', languages: [f.language], required })),
        ],
        rules,
        ...extra,
    });
    const filterChain = new PiiFilterChain([
        { filter: new RegexPiiDetector() },
        ...nerFilters.map(f => ({ filter: f, languages: [f.language], required })),
    ]);
    const deps = {
        traceRepository: new MemoryTraceRepository(),
        vaultRepository: new MemorySecureDataVaultRepository(),
        telemetry: { recordMetric: jest.fn() },
    };
    const runtime = { policy, filterChain, surrogateGenerator: new BuiltinSurrogateGenerator({ secret: SECRET }) };
    const guard = new SecureDataGuard({
        policyService: { resolve: async () => runtime },
        cipher: new AesCipher(SECRET),
        ...deps,
    });
    return { guard, nerFilters, ...deps };
}

const userRequest = (...contents) => ({ llm: { id: 'Fake' }, messages: contents.map(c => (typeof c === 'string' ? { role: 'user', content: c } : c)) });
const llmResponse = (message, toolCalls = []) => ({ message, toolCalls, stopReason: toolCalls.length ? 'tool_use' : 'end_turn', usage: {}, latency: 1 });

describe('SecureDataGuard', () => {
    test('ANONYMIZE + restore (caso de prueba 1)', async () => {
        const { guard } = buildGuard();
        const { request, session } = await guard.protect(userRequest('Por favor envía un reporte a carlos@empresa.com y a la IP 192.168.1.50'));

        expect(request.messages[0].content).toBe('Por favor envía un reporte a <EMAIL_ADDRESS_1> y a la IP <IP_ADDRESS_1>');

        const { response, redactedResponse } = await guard.restore(llmResponse('Entendido, enviaré el reporte a <EMAIL_ADDRESS_1>.'), session);
        expect(response.message).toBe('Entendido, enviaré el reporte a carlos@empresa.com.');
        expect(redactedResponse.message).toBe('Entendido, enviaré el reporte a <EMAIL_ADDRESS_1>.');
    });

    test('BLOCK on input throws a 400 violation naming only the entity (caso de prueba 2)', async () => {
        const { guard, traceRepository } = buildGuard();
        const err = await guard.protect(userRequest('Mi tarjeta de crédito es 4532 0123 4567 8910'), { taskId: 't1' }).catch(e => e);

        expect(err.httpStatus).toBe(400);
        expect(err.toResponseBody()).toEqual({
            error: 'SecurityPolicyViolation',
            message: 'The request was blocked because it contains highly sensitive information (CREDIT_CARD)',
            code: 'SENSITIVE_DATA_POLICY_VIOLATION',
            entities: ['CREDIT_CARD'],
        });
        expect(JSON.stringify(err.toResponseBody())).not.toContain('4532');
        expect((await traceRepository.get('t1')).map(t => t.type)).toEqual(['pii_blocked']);
    });

    test('a Luhn-invalid number is not blocked (caso de prueba 3)', async () => {
        const { guard } = buildGuard();
        await expect(guard.protect(userRequest('El pedido 4532 0123 4567 8911'))).resolves.toBeDefined();
    });

    test('tool call arguments are restored to real values (caso de prueba 4)', async () => {
        const { guard } = buildGuard();
        const { session } = await guard.protect(userRequest('mandale un mail a carlos@empresa.com'));
        const { response } = await guard.restore(llmResponse(null, [{ id: 'c1', name: 'send_mail', input: { to: '<EMAIL_ADDRESS_1>' } }]), session);
        expect(response.toolCalls[0].input).toEqual({ to: 'carlos@empresa.com' });
    });

    test('same token across turns of a task, separate vaults per task, encrypted at rest (casos de prueba 5 y 8)', async () => {
        const { guard, vaultRepository } = buildGuard();
        const turn1 = await guard.protect(userRequest('a: ana@x.com'), { taskId: 't1' });
        const turn3 = await guard.protect(userRequest('a: ana@x.com', { role: 'assistant', content: 'ok' }, 'y bob@x.com'), { taskId: 't1' });
        const other = await guard.protect(userRequest('b: bob@x.com'), { taskId: 't2' });

        expect(turn1.request.messages[0].content).toBe('a: <EMAIL_ADDRESS_1>');
        expect(turn3.request.messages[0].content).toBe('a: <EMAIL_ADDRESS_1>');
        expect(turn3.request.messages[2].content).toBe('y <EMAIL_ADDRESS_2>');
        expect(other.request.messages[0].content).toBe('b: <EMAIL_ADDRESS_1>');

        const stored = await vaultRepository.get('t1');
        expect(stored).toBeTruthy();
        expect(stored).not.toContain('ana@x.com');
    });

    test('output: new API key generated by the model is masked (caso de prueba 6)', async () => {
        const { guard } = buildGuard();
        const { session } = await guard.protect(userRequest('hola'));
        const { response } = await guard.restore(llmResponse('usá sk-ant-api03-abcdefghijklmnopqrstuvwxyz123'), session);
        expect(response.message).toBe('usá <API_KEY>');
    });

    test('output BLOCK → 502 (caso de prueba 17)', async () => {
        const { guard } = buildGuard();
        const { session } = await guard.protect(userRequest('hola'));
        const err = await guard.restore(llmResponse('-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----'), session).catch(e => e);
        expect(err.httpStatus).toBe(502);
        expect(err.code).toBe('SENSITIVE_DATA_OUTPUT_VIOLATION');
    });

    test('audit and redacted copies never contain the real values (caso de prueba 7)', async () => {
        const { guard, traceRepository, telemetry } = buildGuard();
        const out = await guard.protect(userRequest('reporte a carlos@empresa.com, IP 192.168.1.50'), { taskId: 't1' });
        const back = await guard.restore(llmResponse('Ok <EMAIL_ADDRESS_1>'), out.session);
        await guard.protect(userRequest('tarjeta 4532 0123 4567 8910'), { taskId: 't1' }).catch(() => {});

        const recorded = JSON.stringify([await traceRepository.get('t1'), telemetry.recordMetric.mock.calls, out.redactedRequest, back.redactedResponse]);
        for (const secret of ['carlos@empresa.com', '192.168.1.50', '4532 0123 4567 8910']) expect(recorded).not.toContain(secret);
        expect((await traceRepository.get('t1')).find(t => t.type === 'pii_detected').data)
            .toMatchObject({ direction: 'input', entities: { EMAIL_ADDRESS: 1, IP_ADDRESS: 1 }, actions: { ANONYMIZE: 2 }, filters: ['regex'] });
    });

    test('monitor mode: nothing blocked nor modified, wouldBlock audited, redacted copy still masked (caso de prueba 9)', async () => {
        const { guard, traceRepository } = buildGuard({ policy: { mode: 'monitor' } });
        const original = userRequest('Mi tarjeta de crédito es 4532 0123 4567 8910');
        const { request, redactedRequest } = await guard.protect(original, { taskId: 't1' });

        expect(request).toBe(original);
        expect(redactedRequest.messages[0].content).toBe('Mi tarjeta de crédito es <CREDIT_CARD>');
        expect((await traceRepository.get('t1'))[0]).toMatchObject({ type: 'pii_detected', data: { mode: 'monitor', wouldBlock: true } });
    });

    test('failMode closed: a required filter down → 503 (caso de prueba 10)', async () => {
        const { guard } = buildGuard({ ner: [['es', ['Juan']]], nerFailing: true, rules: { input: [{ entity: 'PERSON', action: 'MASK' }] } });
        const err = await guard.protect(userRequest('Hola Juan')).catch(e => e);
        expect(err.httpStatus).toBe(503);
        expect(err.code).toBe('SECURE_DATA_FILTER_UNAVAILABLE');
    });

    test('a non-required filter down is skipped and audited (caso de prueba 10)', async () => {
        const { guard, traceRepository } = buildGuard({ ner: [['es', ['Juan']]], nerFailing: true, required: false, rules: { input: [{ entity: 'EMAIL_ADDRESS', action: 'MASK' }, { entity: 'PERSON', action: 'MASK' }] } });
        const { request } = await guard.protect(userRequest('Hola Juan, a@x.com'), { taskId: 't1' });
        expect(request.messages[0].content).toBe('Hola Juan, <EMAIL_ADDRESS>');
        expect((await traceRepository.get('t1')).map(t => t.type)).toContain('filter_unavailable');
    });

    describe('REPLACE', () => {
        const replaceRules = {
            input: [
                { entity: 'PERSON', action: 'REPLACE', threshold: 0.75 },
                { entity: 'EMAIL_ADDRESS', action: 'REPLACE', threshold: 0.7 },
                { entity: 'PHONE_NUMBER', action: 'REPLACE', threshold: 0.7 },
                { entity: 'IP_ADDRESS', action: 'ANONYMIZE', threshold: 0.7 },
                { entity: 'GOV_ID', action: 'MASK', threshold: 0.8 },
            ],
        };
        const input = 'Escribile a Juan Pérez (juan.perez@acme.com, 11 4567-8901) que su pedido llegó';

        test('LLM never sees real values; the response comes back with them (caso de prueba 12)', async () => {
            const { guard } = buildGuard({ rules: replaceRules, ner: [['es', ['Juan Pérez']]] });
            const { request, session } = await guard.protect(userRequest(input), { taskId: 't1' });
            const sent = request.messages[0].content;

            for (const real of ['Juan', 'Pérez', 'acme.com', '4567-8901']) expect(sent).not.toContain(real);
            const [, fakeName, fakeEmail, fakePhone] = sent.match(/^Escribile a (.+) \((\S+@example\.(?:com|org|net)), (11 \d{4}-\d{4})\) que su pedido llegó$/);

            const { response } = await guard.restore(llmResponse(`Hola ${fakeName}, te llamamos al ${fakePhone} y escribimos a ${fakeEmail}.`), session);
            expect(response.message).toBe('Hola Juan Pérez, te llamamos al 11 4567-8901 y escribimos a juan.perez@acme.com.');
        });

        test('same surrogate across turns, different values never share one (caso de prueba 13)', async () => {
            const { guard } = buildGuard({ rules: replaceRules, ner: [['es', ['Juan Pérez', 'Ana Ruiz']]] });
            const t1 = await guard.protect(userRequest('Hola Juan Pérez'), { taskId: 't1' });
            const t2 = await guard.protect(userRequest('Hola Juan Pérez y Ana Ruiz'), { taskId: 't1' });
            const name1 = t1.request.messages[0].content.replace('Hola ', '');
            expect(t2.request.messages[0].content).toMatch(new RegExp(`^Hola ${name1} y (?!${name1})`));
        });

        test('first-name-only reply is restored (caso de prueba 14)', async () => {
            const { guard } = buildGuard({ rules: replaceRules, ner: [['es', ['Juan Pérez']]] });
            const { request, session } = await guard.protect(userRequest('Soy Juan Pérez'));
            const firstName = request.messages[0].content.replace('Soy ', '').split(' ')[0];
            const { response } = await guard.restore(llmResponse(`Hola ${firstName}!`), session);
            expect(response.message).toBe('Hola Juan!');
        });

        test('action per data type (caso de prueba 15)', async () => {
            const { guard } = buildGuard({ rules: replaceRules, ner: [['es', ['Juan Pérez']]] });
            const { request } = await guard.protect(userRequest('Juan Pérez, IP 10.1.2.3, DNI 12.345.678'));
            expect(request.messages[0].content).toMatch(/^(?!Juan)\S+ \S+, IP <IP_ADDRESS_1>, DNI <GOV_ID>$/);
        });

        test('multi-language: names detected in pt, es and en without declaring the language (casos de prueba 18 y 20)', async () => {
            const { guard, nerFilters } = buildGuard({
                rules: replaceRules,
                ner: [['es', ['María José Fernández']], ['pt', ['João da Silva']], ['en', ['John Smith']]],
            });
            const { request } = await guard.protect(userRequest(
                'Por favor, ligue para João da Silva, obrigado',
                'Llamá a María José Fernández, gracias',
                'Please call John Smith, thank you',
            ));
            const [pt, es, en] = request.messages.map(m => m.content);
            expect(pt).not.toContain('João');
            expect(es).not.toContain('María');
            expect(en).not.toContain('John');
            nerFilters.forEach(f => expect(f.analyze).toHaveBeenCalledTimes(3)); // strategy all

            const ptNames = require('../../infraestructure/output/pii/surrogate/dictionaries/pt-BR.json').firstNames;
            const enNames = require('../../infraestructure/output/pii/surrogate/dictionaries/en-US.json').firstNames;
            expect(ptNames).toContain(pt.match(/ligue para (\S+)/)[1]);
            expect(enNames).toContain(en.match(/call (\S+)/)[1]);
        });
    });

    test('blocks unsupported content when configured', async () => {
        const { guard } = buildGuard({ policy: { inspect: { onUnsupportedContent: 'block' } } });
        const err = await guard.protect(userRequest({ role: 'user', content: [{ type: 'image', source: {} }] })).catch(e => e);
        expect(err.entities).toEqual(['UNSUPPORTED_CONTENT']);
    });

    test('protection off (policy service resolves null) → pass-through', async () => {
        const guard = new SecureDataGuard({ policyService: { resolve: async () => null } });
        const req = userRequest('tarjeta 4532 0123 4567 8910');
        const protectedCall = await guard.protect(req);
        expect(protectedCall).toEqual({ request: req, redactedRequest: req, session: null });
        const res = llmResponse('ok');
        expect(await guard.restore(res, null)).toEqual({ response: res, redactedResponse: res });
    });

    describe('preview (test tool)', () => {
        test('shows detections with their values, what the LLM would get and the substitutions — nothing traced', async () => {
            const { guard, traceRepository, telemetry } = buildGuard();
            const runtime = await guard._policyService.resolve();
            const result = await guard.preview({ text: 'reporte a carlos@empresa.com, IP 10.0.0.1, DNI 12.345.678', llmResponse: 'Listo, escribí a <EMAIL_ADDRESS_1>' }, runtime);

            expect(result).toMatchObject({ enabled: true, mode: 'enforce', blocked: false });
            expect(result.sentToLlm[0].content).toBe('reporte a <EMAIL_ADDRESS_1>, IP <IP_ADDRESS_1>, DNI <GOV_ID>');
            expect(result.sentToLlmText).toBe('reporte a <EMAIL_ADDRESS_1>, IP <IP_ADDRESS_1>, DNI <GOV_ID>');
            expect(result.detections).toEqual(expect.arrayContaining([
                expect.objectContaining({ entity: 'EMAIL_ADDRESS', action: 'ANONYMIZE', value: 'carlos@empresa.com', filter: 'regex' }),
                expect.objectContaining({ entity: 'GOV_ID', action: 'MASK', value: '12.345.678' }),
            ]));
            expect(result.substitutions).toContainEqual({ entity: 'EMAIL_ADDRESS', kind: 'token', real: 'carlos@empresa.com', substitute: '<EMAIL_ADDRESS_1>' });
            expect(result.llmResponse).toMatchObject({ fromLlm: 'Listo, escribí a <EMAIL_ADDRESS_1>', toClient: 'Listo, escribí a carlos@empresa.com' });
            expect(await traceRepository.get('preview')).toEqual([]);
            expect(telemetry.recordMetric).not.toHaveBeenCalled();
        });

        test('without llmResponse the LLM is assumed to echo the protected text, so the restore step is visible', async () => {
            const { guard } = buildGuard();
            const text = 'mail a carlos@empresa.com, DNI 12.345.678';
            const result = await guard.preview({ text }, await guard._policyService.resolve());
            expect(result.llmResponse).toMatchObject({
                simulated: 'echo',
                fromLlm: 'mail a <EMAIL_ADDRESS_1>, DNI <GOV_ID>',
                toClient: 'mail a carlos@empresa.com, DNI <GOV_ID>', // MASK is irreversible
            });
            const given = await guard.preview({ text, llmResponse: 'ok <EMAIL_ADDRESS_1>' }, await guard._policyService.resolve());
            expect(given.llmResponse).toMatchObject({ simulated: 'given', toClient: 'ok carlos@empresa.com' });
            expect(result).toMatchObject({ simulatedLlmResponse: 'mail a <EMAIL_ADDRESS_1>, DNI <GOV_ID>', toClientText: 'mail a carlos@empresa.com, DNI <GOV_ID>' });
        });

        test('a blocked text returns blocked + the detections that caused it (no throw)', async () => {
            const { guard } = buildGuard();
            const result = await guard.preview({ text: 'tarjeta 4532 0123 4567 8910' }, await guard._policyService.resolve());
            expect(result).toMatchObject({ blocked: true, direction: 'input', entities: ['CREDIT_CARD'] });
            expect(result.detections).toContainEqual(expect.objectContaining({ entity: 'CREDIT_CARD', action: 'BLOCK', value: '4532 0123 4567 8910' }));
        });

        test('a blocked simulated LLM response is reported in llmResponse', async () => {
            const { guard } = buildGuard();
            const result = await guard.preview({ text: 'hola', llmResponse: '-----BEGIN PRIVATE KEY-----\nMII\n-----END PRIVATE KEY-----' }, await guard._policyService.resolve());
            expect(result.blocked).toBe(false);
            expect(result.llmResponse).toMatchObject({ blocked: true, entities: ['SECRET'] });
        });

        test('protection off → everything passes through', async () => {
            const { guard } = buildGuard();
            expect(await guard.preview({ text: 'a@x.com' }, null)).toMatchObject({ enabled: false, blocked: false, sentToLlm: [{ role: 'user', content: 'a@x.com' }] });
        });

        test('a violation error never serializes its detections', async () => {
            const { guard } = buildGuard();
            const err = await guard.protect(userRequest('tarjeta 4532 0123 4567 8910'), { includeDetections: true }).catch(e => e);
            expect(err.detections).toHaveLength(1);
            expect(JSON.stringify(err)).not.toContain('4532');
            expect(JSON.stringify(err.toResponseBody())).not.toContain('4532');
        });
    });

    test('system messages are not inspected by default', async () => {
        const { guard } = buildGuard();
        const { request } = await guard.protect(userRequest({ role: 'system', content: 'soporte: help@acme.com' }));
        expect(request.messages[0].content).toBe('soporte: help@acme.com');
    });

    describe('configuration versions (task pinning, audit)', () => {
        test('a task keeps the version it started with; a new task uses the current one', async () => {
            const built = buildGuard();
            const runtime = await built.guard._policyService.resolve();
            let current = { configuration: 'empresa-x-brasil', version: '1.5.2' };
            built.guard._policyService.resolve = jest.fn(async (md, ctx = {}) => ({ ...runtime, ref: ctx.ref ?? current }));

            await built.guard.protect(userRequest('hola'), { taskId: 'task-1' });           // nothing to substitute — still pinned
            current = { configuration: 'empresa-x-brasil', version: '1.5.3' };
            await built.guard.protect(userRequest('mail ana@x.com'), { taskId: 'task-1' });
            await built.guard.protect(userRequest('mail ana@x.com'), { taskId: 'task-2' });

            const refs = built.guard._policyService.resolve.mock.calls.map(c => c[1].ref);
            expect(refs).toEqual([null, { configuration: 'empresa-x-brasil', version: '1.5.2' }, null]);
            const trace = await built.traceRepository.get('task-1');
            // The audit entries say which configuration version acted (never the values).
            expect(JSON.stringify(trace)).toContain('"configuration":"empresa-x-brasil","version":"1.5.2"');
            expect(JSON.stringify(trace)).not.toContain('ana@x.com');
        });

        test('a vault stored before versions existed (bare state) is still read', async () => {
            const built = buildGuard();
            await built.guard.protect(userRequest('mail ana@x.com'), { taskId: 'old' });
            const cipher = new AesCipher(SECRET);
            const state = JSON.parse(cipher.decrypt(await built.vaultRepository.get('old')));
            await built.vaultRepository.save('old', cipher.encrypt(JSON.stringify(state.vault)), 60); // old format
            const { session } = await built.guard.protect(userRequest('otra vez ana@x.com'), { taskId: 'old' });
            const { response } = await built.guard.restore(llmResponse('ok <EMAIL_ADDRESS_1>'), session);
            expect(response.message).toBe('ok ana@x.com');
        });
    });
});
