// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const IdentityResolver = require('./IdentityResolver');

describe('IdentityResolver', () => {
    let resolver;

    beforeEach(() => {
        resolver = new IdentityResolver();
    });

    describe('resolve — untrusted connection (default)', () => {
        test('builds origin from the authenticated principal, connection stays null', () => {
            const metadata = resolver.resolve({
                principal: { preferred_username: 'jdoe', realm_access: { roles: ['agent-user'] } },
                sessionId: 'sess-1'
            });
            expect(metadata.origin).toEqual({ sessionId: 'sess-1', username: 'jdoe', roles: ['agent-user'] });
            expect(metadata.connection).toBeNull();
            expect(metadata.hopCount).toBe(0);
            expect(metadata.taskId).toBeNull();
        });

        test('falls back to username, then sub, when preferred_username is absent', () => {
            expect(resolver.resolve({ principal: { username: 'alice' } }).origin.username).toBe('alice');
            expect(resolver.resolve({ principal: { sub: 'sub-123' } }).origin.username).toBe('sub-123');
            expect(resolver.resolve({ principal: {} }).origin.username).toBeNull();
        });

        test('a client-declared rolesOverride is ignored when the connection is not a trusted service', () => {
            const metadata = resolver.resolve({
                principal: { preferred_username: 'jdoe', realm_access: { roles: ['agent-user'] } },
                rolesOverride: { username: 'spoofed', roles: ['admin'] },
                trustedServiceUsernames: ['agent-server-svc']
            });
            expect(metadata.origin.username).toBe('jdoe');
            expect(metadata.origin.roles).toEqual(['agent-user']);
            expect(metadata.connection).toBeNull();
        });

        test('carries hostInfo through untouched, and null when absent', () => {
            const withHost = resolver.resolve({ hostInfo: { remoteIp: '10.0.0.1', podId: 'pod-1' } });
            expect(withHost.host).toEqual({ remoteIp: '10.0.0.1', podId: 'pod-1' });
            expect(resolver.resolve({}).host).toBeNull();
        });
    });

    describe('resolve — trusted service override', () => {
        test('honors rolesOverride when the connection username is in trustedServiceUsernames', () => {
            const metadata = resolver.resolve({
                principal: { preferred_username: 'agent-server-svc', realm_access: { roles: ['service'] } },
                sessionId: 'sess-2',
                rolesOverride: { username: 'end-user', roles: ['debtor-agent'], sessionId: 'sess-relayed' },
                trustedServiceUsernames: ['agent-server-svc']
            });
            expect(metadata.origin).toEqual({ sessionId: 'sess-relayed', username: 'end-user', roles: ['debtor-agent'] });
            expect(metadata.connection).toEqual({ sessionId: 'sess-2', username: 'agent-server-svc', roles: ['service'] });
        });

        test('carries the pinned tool transformation version (also null) only from a trusted service', () => {
            const trusted = (toolTransformation) => resolver.resolve({
                principal: { preferred_username: 'agent-server-svc' },
                rolesOverride: { username: 'end-user', roles: ['r'], toolTransformation },
                trustedServiceUsernames: ['agent-server-svc']
            });
            expect(trusted('demo@1.0.0').toolTransformation).toBe('demo@1.0.0');
            expect(trusted(null).toolTransformation).toBeNull();
            expect('toolTransformation' in trusted(undefined)).toBe(false);

            const untrusted = resolver.resolve({
                principal: { preferred_username: 'jdoe' },
                rolesOverride: { toolTransformation: 'other@9.0.0' },
                trustedServiceUsernames: ['agent-server-svc']
            });
            expect('toolTransformation' in untrusted).toBe(false);
        });

        test('falls back to the connection identity for any override field left unset', () => {
            const metadata = resolver.resolve({
                principal: { preferred_username: 'agent-server-svc' },
                sessionId: 'sess-2',
                rolesOverride: {},
                trustedServiceUsernames: ['agent-server-svc']
            });
            expect(metadata.origin.sessionId).toBe('sess-2');
            expect(metadata.origin.username).toBe('agent-server-svc');
            expect(metadata.origin.roles).toEqual([]);
        });

        test('honors a forged traceparent even for an untrusted connection — audit-only, never used for authorization', () => {
            const metadata = resolver.resolve({
                principal: { preferred_username: 'jdoe' },
                rolesOverride: { traceparent: 'trace-abc' },
                trustedServiceUsernames: []
            });
            expect(metadata.connection).toBeNull();
            expect(metadata.traceparent).toBe('trace-abc');
        });
    });

    describe('_extractRoles', () => {
        test('filters out Keycloak internal roles', () => {
            const roles = resolver._extractRoles({
                realm_access: { roles: ['offline_access', 'uma_authorization', 'default-roles-master', 'billing-admin'] }
            });
            expect(roles).toEqual(['billing-admin']);
        });

        test('returns an empty array when realm_access is absent', () => {
            expect(resolver._extractRoles({})).toEqual([]);
            expect(resolver._extractRoles(undefined)).toEqual([]);
        });
    });
});
