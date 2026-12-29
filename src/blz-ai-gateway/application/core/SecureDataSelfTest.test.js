// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const SecureDataSelfTest = require('./SecureDataSelfTest');
const SecureDataGuard = require('./SecureDataGuard');
const SecurityPolicy = require('../helper/secureData/SecurityPolicy');
const SecureDataSelfTestFailedError = require('../helper/secureData/SecureDataSelfTestFailedError');
const PiiFilterChain = require('../../infraestructure/output/pii/PiiFilterChain');
const RegexPiiDetector = require('../../infraestructure/output/pii/RegexPiiDetector');

const rules = {
    input: [
        { entity: 'CREDIT_CARD', action: 'BLOCK', threshold: 0.85 },
        { entity: 'EMAIL_ADDRESS', action: 'ANONYMIZE', threshold: 0.7 },
        { entity: 'GOV_ID', action: 'MASK', threshold: 0.8 },
    ],
};
const runtimeWith = (tests) => ({
    policy: SecurityPolicy.from({ filters: [{ name: 'regex', type: 'regex' }], rules, tests }),
    filterChain: new PiiFilterChain([{ filter: new RegexPiiDetector() }]),
    surrogateGenerator: null,
});

describe('SecureDataSelfTest', () => {
    test('passing cases: every kind of expectation', async () => {
        const result = await SecureDataSelfTest.run(runtimeWith([
            { name: 'email anonimizado y restaurado', text: 'mail a juan@acme.com',
              expect: { blocked: false, detected: ['EMAIL_ADDRESS'], notDetected: ['CREDIT_CARD'], sentToLlm: 'mail a <EMAIL_ADDRESS_1>',
                        sentToLlmNotContains: ['juan@acme.com'], toClient: 'mail a juan@acme.com' } },
            { name: 'respuesta simulada', text: 'mail a juan@acme.com', llmResponse: 'ok <EMAIL_ADDRESS_1>',
              expect: { toClientContains: ['juan@acme.com'], toClientNotContains: ['<EMAIL_ADDRESS_1>'] } },
            { name: 'tarjeta bloqueada', text: 'tarjeta 4532 0123 4567 8910', expect: { blocked: true, blockedEntities: ['CREDIT_CARD'] } },
            { name: 'DNI enmascarado', text: 'DNI 12.345.678', expect: { sentToLlmContains: ['<GOV_ID>'], toClientNotContains: ['12.345.678'] } },
        ]));
        expect(result).toMatchObject({ status: 'passed', total: 4, passed: 4, failed: 0 });
        expect(result.durationMs).toEqual(expect.any(Number));
        expect(result.results.every(r => Number.isInteger(r.durationMs))).toBe(true);
        expect(result.results[0]).toMatchObject({ passed: true, failures: [], sentToLlm: 'mail a <EMAIL_ADDRESS_1>', toClient: 'mail a juan@acme.com' });
    });

    test('failing cases report one message per unmet expectation', async () => {
        const result = await SecureDataSelfTest.run(runtimeWith([
            { name: 'debería bloquear pero no', text: 'hola', expect: { blocked: true } },
            { name: 'DNI que se espera restaurado', text: 'DNI 12.345.678', expect: { toClient: 'DNI 12.345.678', detected: ['IBAN'] } },
            { name: 'se bloquea pero se esperaba texto', text: 'tarjeta 4532 0123 4567 8910', expect: { sentToLlmContains: ['tarjeta'] } },
        ]));
        expect(result).toMatchObject({ status: 'failed', total: 3, passed: 0, failed: 3 });
        const [a, b, c] = result.results;
        expect(a.failures).toEqual(['Expected it to be blocked, but it was not']);
        expect(b.failures).toEqual(expect.arrayContaining(['Expected IBAN to be detected', 'what the client receives: expected "DNI 12.345.678", got "DNI <GOV_ID>"']));
        expect(c.failures).toEqual(['There is nothing to compare for what the LLM receives (was the test blocked?)']);
    });

    test('a test that throws is a failure, not a crash', async () => {
        const runtime = runtimeWith([{ name: 'filtro caído', text: 'x', expect: {} }]);
        runtime.filterChain = { run: async () => { throw new Error('boom'); } };
        const result = await SecureDataSelfTest.run(runtime);
        expect(result.results[0]).toMatchObject({ passed: false, failures: ['Error running the test: boom'] });
    });

    test('no tests or protection off → status none', async () => {
        expect((await SecureDataSelfTest.run(runtimeWith([]))).status).toBe('none');
        expect((await SecureDataSelfTest.run(null)).status).toBe('none');
    });

    test('SecureDataGuard refuses LLM calls while the self-tests are failing; preview still works', async () => {
        const runtime = runtimeWith([{ name: 'roto', text: 'hola', expect: { blocked: true } }]);
        runtime.selfTest = await SecureDataSelfTest.run(runtime);
        const guard = new SecureDataGuard({ policyService: { resolve: async () => runtime } });

        const err = await guard.protect({ llm: { id: 'X' }, messages: [{ role: 'user', content: 'hola' }] }).catch(e => e);
        expect(err).toBeInstanceOf(SecureDataSelfTestFailedError);
        expect(err).toMatchObject({ httpStatus: 503, code: 'SECURE_DATA_SELF_TEST_FAILED', failedTests: ['roto'] });

        await expect(guard.preview({ text: 'mail a a@x.com' }, runtime)).resolves.toMatchObject({ sentToLlmText: 'mail a <EMAIL_ADDRESS_1>' });
    });

    test('SecurityPolicy validates the test cases', () => {
        const base = { filters: [{ name: 'regex', type: 'regex' }] };
        expect(() => SecurityPolicy.from({ ...base, tests: [{ name: 'a', text: 'x' }, { name: 'a', text: 'y' }] })).toThrow('duplicated test name(s): a');
        expect(() => SecurityPolicy.from({ ...base, tests: [{ name: 'sin texto' }] })).toThrow('needs text or messages');
        expect(() => SecurityPolicy.from({ ...base, tests: [{ name: 'a', text: 'x', expect: { typo: 1 } }] })).toThrow('Invalid security.dataProtection');
    });
});
