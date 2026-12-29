// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const AuthResolver = require('./AuthResolver');

describe('AuthResolver — _meta.authorization (caller token from the AI Gateway)', () => {
    const r = new AuthResolver();
    const caller = { callerAuthorization: 'Bearer user-tok' };

    test('used for a service with no auth type or bearer, over session headers and config', () => {
        expect(r.resolve(null, {}, { authorization: 'Bearer gateway-svc' }, caller).authHeaders).toEqual({ Authorization: 'Bearer user-tok' });
        expect(r.resolve({ type: 'bearer', token: 'static' }, {}, {}, caller).authHeaders).toEqual({ Authorization: 'Bearer user-tok' });
    });

    test('__auth_* args still win', () => {
        expect(r.resolve(null, { __auth_token: 'explicit' }, {}, caller).authHeaders).toEqual({ Authorization: 'Bearer explicit' });
    });

    test('ignored for apikey/basic services, which keep their own credential', () => {
        expect(r.resolve({ type: 'apikey', header: 'X-Api-Key', value: 'k' }, {}, {}, caller).authHeaders).toEqual({ 'X-Api-Key': 'k' });
    });

    test('ignored unless it is a Bearer value', () => {
        expect(r.resolve(null, {}, {}, { callerAuthorization: 'Basic abc' }).authHeaders).toEqual({});
    });
});
