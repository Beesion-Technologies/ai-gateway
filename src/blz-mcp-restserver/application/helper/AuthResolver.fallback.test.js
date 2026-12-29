// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const AuthResolver = require('./AuthResolver');

const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;

describe('AuthResolver — a caller credential is propagated only when valid, else the service one is used', () => {
    const r = new AuthResolver();
    const basicSvc  = { type: 'basic', username: 'svc', password: 'svc-pw' };
    const bearerSvc = { type: 'bearer', token: 'svc-tok' };
    const apikeySvc = { type: 'apikey', header: 'X-Api-Key', value: 'svc-key' };
    let warn;
    beforeEach(() => { warn = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
    afterEach(() => warn.mockRestore());

    describe('__auth_* args', () => {
        test('a valid credential of the service type is propagated', () => {
            expect(r.resolve(basicSvc, { __auth_username: 'u', __auth_password: 'p' }).authHeaders).toEqual({ Authorization: basic('u', 'p') });
            expect(r.resolve(bearerSvc, { __auth_token: ' t ' }).authHeaders).toEqual({ Authorization: 'Bearer t' });
            expect(r.resolve(apikeySvc, { __auth_apikey_header: 'x-api-key', __auth_apikey_value: 'k' }).authHeaders).toEqual({ 'X-Api-Key': 'k' });
        });

        test('any valid credential is propagated to a service with no auth type', () => {
            expect(r.resolve(null, { __auth_token: 't' }).authHeaders).toEqual({ Authorization: 'Bearer t' });
        });

        test('empty values fall back to the service credential', () => {
            expect(r.resolve(basicSvc, { __auth_token: '', __auth_username: '  ', __auth_password: '' }).authHeaders).toEqual({ Authorization: basic('svc', 'svc-pw') });
            expect(r.resolve(bearerSvc, { __auth_token: '   ' }).authHeaders).toEqual({ Authorization: 'Bearer svc-tok' });
            expect(warn).not.toHaveBeenCalled();
        });

        test('a credential not of the service type falls back to the service credential', () => {
            expect(r.resolve(basicSvc, { __auth_token: 'user-tok' }).authHeaders).toEqual({ Authorization: basic('svc', 'svc-pw') });
            expect(r.resolve(bearerSvc, { __auth_username: 'u', __auth_password: 'p' }).authHeaders).toEqual({ Authorization: 'Bearer svc-tok' });
            expect(r.resolve(apikeySvc, { __auth_apikey_header: 'X-Other', __auth_apikey_value: 'k' }).authHeaders).toEqual({ 'X-Api-Key': 'svc-key' });
            expect(warn).toHaveBeenCalled();
        });

        test('malformed credentials fall back (token with spaces, basic without password)', () => {
            expect(r.resolve(bearerSvc, { __auth_token: 'a b' }).authHeaders).toEqual({ Authorization: 'Bearer svc-tok' });
            expect(r.resolve(basicSvc, { __auth_username: 'u' }).authHeaders).toEqual({ Authorization: basic('svc', 'svc-pw') });
        });

        test('__auth_* are always stripped from the args sent to the backend', () => {
            expect(r.resolve(basicSvc, { __auth_token: 'x', debtorId: '1' }).cleanArgs).toEqual({ debtorId: '1' });
        });
    });

    describe('_meta.authorization (propagated bearer)', () => {
        test('ignored for a basic service, which keeps its credential', () => {
            expect(r.resolve(basicSvc, {}, {}, { callerAuthorization: 'Bearer user-tok' }).authHeaders).toEqual({ Authorization: basic('svc', 'svc-pw') });
        });

        test('an empty bearer falls back to the service credential', () => {
            expect(r.resolve(bearerSvc, {}, {}, { callerAuthorization: 'Bearer ' }).authHeaders).toEqual({ Authorization: 'Bearer svc-tok' });
        });
    });

    describe('caller headers', () => {
        test('a valid Basic header is propagated to a basic service', () => {
            expect(r.resolve(basicSvc, {}, { authorization: basic('u', 'p') }).authHeaders).toEqual({ Authorization: basic('u', 'p') });
        });

        test('an empty or undecodable Basic header falls back to the service credential', () => {
            expect(r.resolve(basicSvc, {}, { authorization: 'Basic ' }).authHeaders).toEqual({ Authorization: basic('svc', 'svc-pw') });
            expect(r.resolve(basicSvc, {}, { authorization: basic('', '') }).authHeaders).toEqual({ Authorization: basic('svc', 'svc-pw') });
            expect(r.resolve(basicSvc, {}, { authorization: 'Basic !!!' }).authHeaders).toEqual({ Authorization: basic('svc', 'svc-pw') });
        });

        test('a Bearer header on a basic service falls back to the service credential', () => {
            expect(r.resolve(basicSvc, {}, { authorization: 'Bearer user-tok' }).authHeaders).toEqual({ Authorization: basic('svc', 'svc-pw') });
        });

        test('an empty apikey header falls back to the service credential', () => {
            expect(r.resolve(apikeySvc, {}, { 'x-api-key': ' ' }).authHeaders).toEqual({ 'X-Api-Key': 'svc-key' });
        });
    });
});
