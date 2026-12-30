// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const { grantOptions } = require('./GrantOptions');

test('patterns first, then the names, then saved values that no longer exist', () => {
    expect(grantOptions('tools', ['crm__b', 'crm__a', 'plain', 'crm__a'], ['crm__a', 'old__*'])).toEqual(['*', 'crm__*', 'crm__a', 'crm__b', 'plain', 'old__*']);
    expect(grantOptions('models', ['claude-x-1', 'claude-x-2', 'o3'])).toEqual(['*', 'claude-*', 'claude-x-1', 'claude-x-2', 'o3']);
    expect(grantOptions('tools', ['crm__a'], [], { patterns: false })).toEqual(['crm__a']);
    expect(grantOptions('resources', ['file:///a-b__c'])).toEqual(['*', 'file:///a-b__c']);
});
