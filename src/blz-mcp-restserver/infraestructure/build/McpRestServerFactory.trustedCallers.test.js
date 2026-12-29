// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const McpRestServerFactory = require('./McpRestServerFactory');

describe('McpRestServerFactory.buildTrustedCallerUsernames', () => {
    const build = (security) => new McpRestServerFactory({ config: { security } }).buildTrustedCallerUsernames();

    test('unset → none', () => {
        expect(build(undefined)).toEqual([]);
    });

    test('array or comma-separated string (env var)', () => {
        expect(build({ trustedCallerUsernames: ['ai-gateway', 'other'] })).toEqual(['ai-gateway', 'other']);
        expect(build({ trustedCallerUsernames: 'ai-gateway, other,' })).toEqual(['ai-gateway', 'other']);
    });
});
