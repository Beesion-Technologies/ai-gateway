// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AuthorizationService = require('./AuthorizationService');

/**
 * Minimal in-memory double for AuthorizationRepository — enough surface
 * for AuthorizationService (getPermission/getRole/savePermission/saveRole).
 */
class FakeAuthorizationRepository {
    constructor() {
        this.permissions = new Map();
        this.roles = new Map();
    }
    async getPermission(name) { return this.permissions.get(name) ?? null; }
    async getRole(name) { return this.roles.get(name) ?? null; }
    async savePermission(perm) { this.permissions.set(perm.name, perm); return perm; }
    async saveRole(role) { this.roles.set(role.name, role); return role; }
}

describe('AuthorizationService', () => {
    let repo;
    let service;

    beforeEach(() => {
        repo = new FakeAuthorizationRepository();
        service = new AuthorizationService(repo);
    });

    describe('deny by default', () => {
        test('unknown role denies everything', async () => {
            expect(await service.isToolAllowed('billing__getInvoice', 'ghost-role')).toBe(false);
        });

        test('empty roles array denies everything', async () => {
            await service.load({
                permissions: [{ name: 'p1', tools: ['billing__getInvoice'] }],
                roles: [{ name: 'billing', permissions: ['p1'] }]
            });
            expect(await service.isToolAllowed('billing__getInvoice', [])).toBe(false);
        });

        test("there is no bypass for role '*' — an undefined role denies same as any other unknown role", async () => {
            expect(await service.isToolAllowed('billing__getInvoice', '*')).toBe(false);
            expect(await service.isSkillAllowed('billing__invoice_read', '*')).toBe(false);
        });
    });

    describe('isToolAllowed / isSkillAllowed — direct grants', () => {
        beforeEach(async () => {
            await service.load({
                permissions: [{ name: 'billing-read', tools: ['billing__getInvoice'], skills: ['billing__invoice_read'] }],
                roles: [{ name: 'billing-viewer', permissions: ['billing-read'] }]
            });
        });

        test('allows a tool explicitly granted to the role', async () => {
            expect(await service.isToolAllowed('billing__getInvoice', 'billing-viewer')).toBe(true);
        });

        test('denies a tool not granted to the role', async () => {
            expect(await service.isToolAllowed('billing__deleteInvoice', 'billing-viewer')).toBe(false);
        });

        test('allows a skill explicitly granted to the role', async () => {
            expect(await service.isSkillAllowed('billing__invoice_read', 'billing-viewer')).toBe(true);
        });

        test('accepts a single role string or an array of roles', async () => {
            expect(await service.isToolAllowed('billing__getInvoice', ['nope', 'billing-viewer'])).toBe(true);
        });
    });

    describe('wildcard patterns', () => {
        beforeEach(async () => {
            await service.load({
                permissions: [{ name: 'debtor-ns', tools: ['debtorManagement__*', 'mcp__*FinancialAid'] }],
                roles: [{ name: 'debtor-agent', permissions: ['debtor-ns'] }]
            });
        });

        test('namespace wildcard matches any tool in the namespace', async () => {
            expect(await service.isToolAllowed('debtorManagement__search', 'debtor-agent')).toBe(true);
            expect(await service.isToolAllowed('debtorManagement__update', 'debtor-agent')).toBe(true);
        });

        test('namespace wildcard does not match outside the namespace', async () => {
            expect(await service.isToolAllowed('billing__getInvoice', 'debtor-agent')).toBe(false);
        });

        test('suffix wildcard matches by ending', async () => {
            expect(await service.isToolAllowed('mcp__getFinancialAid', 'debtor-agent')).toBe(true);
            expect(await service.isToolAllowed('mcp__getFinancialAidHistory', 'debtor-agent')).toBe(false);
        });
    });

    describe('role extends — transitive inheritance', () => {
        test('a role inherits grants from roles it extends, recursively', async () => {
            await service.load({
                permissions: [
                    { name: 'read-base', tools: ['common__ping'] },
                    { name: 'billing-read', tools: ['billing__getInvoice'] }
                ],
                roles: [
                    { name: 'base', permissions: ['read-base'] },
                    { name: 'billing-viewer', extends: ['base'], permissions: ['billing-read'] },
                    { name: 'billing-admin', extends: ['billing-viewer'] }
                ]
            });

            expect(await service.isToolAllowed('common__ping', 'billing-admin')).toBe(true);
            expect(await service.isToolAllowed('billing__getInvoice', 'billing-admin')).toBe(true);
        });

        test('is cycle-safe when roles extend each other in a loop', async () => {
            await service.load({
                permissions: [{ name: 'p1', tools: ['a__tool'] }],
                roles: [
                    { name: 'role-a', extends: ['role-b'], permissions: ['p1'] },
                    { name: 'role-b', extends: ['role-a'] }
                ]
            });
            await expect(service.isToolAllowed('a__tool', 'role-a')).resolves.toBe(true);
        });
    });

    describe('permission extends — transitive inheritance', () => {
        test('a permission inherits grants from permissions it extends, recursively', async () => {
            await service.load({
                permissions: [
                    { name: 'base-perm', tools: ['common__ping'] },
                    { name: 'mid-perm', extends: ['base-perm'], tools: ['billing__getInvoice'] },
                    { name: 'top-perm', extends: ['mid-perm'] }
                ],
                roles: [{ name: 'viewer', permissions: ['top-perm'] }]
            });

            expect(await service.isToolAllowed('common__ping', 'viewer')).toBe(true);
            expect(await service.isToolAllowed('billing__getInvoice', 'viewer')).toBe(true);
        });
    });

    describe('requiresApproval', () => {
        test('resolves an approval requirement declared on the exact role', async () => {
            await service.load({
                permissions: [{ name: 'sensitive', tools: ['debtor__waiveBalance'] }],
                roles: [{
                    name: 'debtor-agent',
                    permissions: ['sensitive'],
                    requiresApproval: [{ permission: 'sensitive', approvedBy: 'supervisor', reason: 'financial write' }]
                }]
            });

            const result = await service.requiresApproval('debtor__waiveBalance', 'debtor-agent');
            expect(result).toEqual({ approvedBy: 'supervisor', reason: 'financial write' });
        });

        test('resolves an approval requirement declared on an ancestor role', async () => {
            await service.load({
                permissions: [{ name: 'sensitive', tools: ['debtor__waiveBalance'] }],
                roles: [
                    {
                        name: 'base-approval',
                        permissions: ['sensitive'],
                        requiresApproval: [{ permission: 'sensitive', approvedBy: 'supervisor', reason: 'financial write' }]
                    },
                    { name: 'debtor-agent', extends: ['base-approval'] }
                ]
            });

            const result = await service.requiresApproval('debtor__waiveBalance', 'debtor-agent');
            expect(result).toEqual({ approvedBy: 'supervisor', reason: 'financial write' });
        });

        test('returns null when no matching requiresApproval entry exists', async () => {
            await service.load({
                permissions: [{ name: 'p1', tools: ['a__tool'] }],
                roles: [{ name: 'r1', permissions: ['p1'] }]
            });
            expect(await service.requiresApproval('a__tool', 'r1')).toBeNull();
        });
    });

    describe('resolveGrants', () => {
        test('unions grants across multiple roles', async () => {
            await service.load({
                permissions: [
                    { name: 'p-billing', tools: ['billing__getInvoice'] },
                    { name: 'p-debtor', tools: ['debtor__search'] }
                ],
                roles: [
                    { name: 'billing-viewer', permissions: ['p-billing'] },
                    { name: 'debtor-agent', permissions: ['p-debtor'] }
                ]
            });

            const grants = await service.resolveGrants(['billing-viewer', 'debtor-agent']);
            expect([...grants.tools].sort()).toEqual(['billing__getInvoice', 'debtor__search']);
        });

        test('listToolsForRole returns a sorted array', async () => {
            await service.load({
                permissions: [{ name: 'p1', tools: ['z__tool', 'a__tool'] }],
                roles: [{ name: 'r1', permissions: ['p1'] }]
            });
            expect(await service.listToolsForRole('r1')).toEqual(['a__tool', 'z__tool']);
        });
    });

    describe('load — additive merge semantics', () => {
        test('a second load() call merges tools/skills without duplicating or dropping existing ones', async () => {
            await service.load({ permissions: [{ name: 'p1', tools: ['a__tool'] }], roles: [] });
            await service.load({ permissions: [{ name: 'p1', tools: ['a__tool', 'b__tool'] }], roles: [] });

            const perm = await service.getPermission('p1');
            expect(perm.tools).toEqual(['a__tool', 'b__tool']);
        });

        test('a second load() call merges role permissions and preserves requiresApproval when omitted', async () => {
            await service.load({
                roles: [{ name: 'r1', permissions: ['p1'], requiresApproval: [{ permission: 'p1', approvedBy: 'x', reason: 'y' }] }]
            });
            await service.load({ roles: [{ name: 'r1', permissions: ['p2'] }] });

            const role = await service.getRole('r1');
            expect(role.permissions).toEqual(['p1', 'p2']);
            expect(role.requiresApproval).toEqual([{ permission: 'p1', approvedBy: 'x', reason: 'y' }]);
        });
    });

    describe('CRUD guards', () => {
        test('createPermission throws when the name already exists', async () => {
            await service.createPermission('dup');
            await expect(service.createPermission('dup')).rejects.toThrow('Permission "dup" already exists');
        });

        test('createRole throws when the name already exists', async () => {
            await service.createRole('dup');
            await expect(service.createRole('dup')).rejects.toThrow('Role "dup" already exists');
        });

        test('updatePermission throws when the permission does not exist', async () => {
            await expect(service.updatePermission({ name: 'ghost' })).rejects.toThrow('Permission "ghost" not found');
        });

        test('updateRole throws when the role does not exist', async () => {
            await expect(service.updateRole({ name: 'ghost' })).rejects.toThrow('Role "ghost" not found');
        });
    });
});
