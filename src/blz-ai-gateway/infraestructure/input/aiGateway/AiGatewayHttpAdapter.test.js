// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AiGatewayHttpAdapter = require('./AiGatewayHttpAdapter');
const SecurityPolicyViolationError = require('../../../application/helper/secureData/SecurityPolicyViolationError');
const SecureDataFilterUnavailableError = require('../../../application/helper/secureData/SecureDataFilterUnavailableError');

// Minimal hapi response toolkit double: h.response(body).code(status) → { body, status }.
const h = { response: (body) => ({ code: (status) => ({ body, status }) }) };
const handle = (fn) => AiGatewayHttpAdapter.prototype._handle.call({}, h, fn);

describe('AiGatewayHttpAdapter._handle', () => {
    test('a blocked request → 400 with the structured body', async () => {
        const res = await handle(async () => { throw new SecurityPolicyViolationError({ entities: ['CREDIT_CARD'] }); });
        expect(res).toEqual({
            status: 400,
            body: {
                error: 'SecurityPolicyViolation',
                message: 'The request was blocked because it contains highly sensitive information (CREDIT_CARD)',
                code: 'SENSITIVE_DATA_POLICY_VIOLATION',
                entities: ['CREDIT_CARD'],
            },
        });
    });

    test('a blocked LLM response → 502', async () => {
        const res = await handle(async () => { throw new SecurityPolicyViolationError({ entities: ['SECRET'], direction: 'output' }); });
        expect(res.status).toBe(502);
        expect(res.body.code).toBe('SENSITIVE_DATA_OUTPUT_VIOLATION');
    });

    test('a required filter down → 503', async () => {
        const res = await handle(async () => { throw new SecureDataFilterUnavailableError(['presidio-es']); });
        expect(res.status).toBe(503);
        expect(res.body).toMatchObject({ code: 'SECURE_DATA_FILTER_UNAVAILABLE', filters: ['presidio-es'] });
    });

    test('errors without httpStatus keep the existing message-based mapping', async () => {
        expect((await handle(async () => { throw new Error('Agent "x" not found'); })).status).toBe(404);
        expect((await handle(async () => { throw new Error('boom'); }))).toEqual({ status: 500, body: { error: 'boom', code: 'INTERNAL_ERROR', message: 'boom' } });
        expect((await handle(async () => ({ ok: 1 })))).toEqual({ status: 200, body: { ok: 1 } });
    });
});
