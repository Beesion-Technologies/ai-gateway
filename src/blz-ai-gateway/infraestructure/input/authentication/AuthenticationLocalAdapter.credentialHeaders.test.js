// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const AuthenticationLocalAdapter = require('./AuthenticationLocalAdapter');

describe('AuthenticationLocalAdapter.credentialHeaders', () => {
    test('apikey → its header (lower-case); bearer/basic → authorization', () => {
        expect(new AuthenticationLocalAdapter({ type: 'apikey', header: 'X-Mcp-Api-Key', value: 'k' }).credentialHeaders).toEqual(['x-mcp-api-key']);
        expect(new AuthenticationLocalAdapter({ type: 'bearer', token: 't' }).credentialHeaders).toEqual(['authorization']);
        expect(new AuthenticationLocalAdapter({ type: 'basic', username: 'u', password: 'p' }).credentialHeaders).toEqual(['authorization']);
    });
});
