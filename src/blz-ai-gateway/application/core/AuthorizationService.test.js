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

        test('every kind of grant is stored on create, load and update, and resolved for the role', async () => {
            const grants = { tools: ['git__*'], skills: ['agent__ask'], resources: ['file:///a'], prompts: ['sum'], methods: ['mcp.*'], models: ['claude-*'], connections: ['git'] };
            expect(await service.createPermission('all', grants)).toEqual({ name: 'all', extends: [], ...grants });
            await service.load({ permissions: [{ name: 'seed', resources: ['file:///b'], connections: ['crm'] }], roles: [{ name: 'r', permissions: ['all', 'seed'] }] });
            await service.updatePermission({ name: 'seed', prompts: ['tr'] });
            expect(await service.listGrantsForRole('r')).toEqual({ ...grants, resources: ['file:///a', 'file:///b'], prompts: ['sum', 'tr'], connections: ['crm', 'git'] });
            expect((await service.listGrantsForRole('ghost')).tools).toEqual([]);
        });

        test('explainGrants follows the extends of roles and permissions, cycles included, reading each level once', async () => {
            await service.load({
                permissions: [{ name: 'read', tools: ['crm__get'], extends: ['base'] }, { name: 'base', tools: ['ping'], extends: ['read'] }, { name: 'write', tools: ['crm__set'] }],
                roles: [{ name: 'viewer', permissions: ['read'], extends: ['agent'] }, { name: 'agent', permissions: ['write'], extends: ['viewer'] }],
            });
            repo.getPermissions = jest.fn(async names => names.map(n => repo.permissions.get(n)).filter(Boolean));
            const found = (await service.explainGrants(['agent', 'ghost'])).map(({ role, permission, path }) => [role, permission, path.join('>')]);
            expect(found).toEqual([['agent', 'write', 'agent>write'], ['agent', 'read', 'agent>viewer>read'], ['agent', 'base', 'agent>viewer>read>base']]);
            expect(repo.getPermissions).toHaveBeenCalledTimes(2);
        });

        test('checkGrant tells through which grant a role covers a name', async () => {
            await service.load({ permissions: [{ name: 'p', tools: ['crm__*', 'crm__get'] }], roles: [{ name: 'r', permissions: ['p'] }] });
            const check = async (kind, name) => { const { allowed, grantedBy, reason } = await service.checkGrant('r', kind, name); return [allowed, grantedBy, reason]; };
            expect(await check('tools', 'crm__get')).toEqual([true, 'crm__get', 'name']);
            expect(await check('tools', 'crm__list')).toEqual([true, 'crm__*', 'pattern']);
            expect(await check('tools', 'git__log')).toEqual([false, null, 'no-match']);
            expect(await check('skills', 'a__b')).toEqual([false, null, 'no-grants']);
            await expect(service.checkGrant('r', 'planets', 'x')).rejects.toMatchObject({ code: 'INVALID_GRANT_KIND' });
            await expect(service.checkGrant('r', 'tools')).rejects.toMatchObject({ code: 'INVALID_GRANT_NAME' });
            await expect(service.checkGrant('ghost', 'tools', 'x')).rejects.toMatchObject({ httpStatus: 404 });
        });

        test('an update adds; with replace the lists sent take the place of the stored ones', async () => {
            await service.createPermission('p', { tools: ['a', 'b'], models: ['m'] });
            expect((await service.updatePermission({ name: 'p', tools: ['c'] })).tools).toEqual(['a', 'b', 'c']);
            const replaced = await service.updatePermission({ name: 'p', tools: ['c'], models: [], replace: true });
            expect(replaced).toMatchObject({ tools: ['c'], models: [] });
            expect(replaced).not.toHaveProperty('replace');
            expect((await service.updatePermission({ name: 'p', skills: ['s'], replace: true })).tools).toEqual(['c']); // left out = kept
            await expect(service.updatePermission({ name: 'p', tools: 'c', replace: true })).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_GRANTS' });

            await service.createRole('r', { permissions: ['p', 'q'], extends: ['base'] });
            expect((await service.updateRole({ name: 'r', permissions: ['x'] })).permissions).toEqual(['p', 'q', 'x']);
            expect(await service.updateRole({ name: 'r', permissions: ['p'], extends: [], replace: true })).toEqual({ name: 'r', permissions: ['p'], extends: [], requiresApproval: [] });
        });

        test('updateRole throws when the role does not exist', async () => {
            await expect(service.updateRole({ name: 'ghost' })).rejects.toThrow('Role "ghost" not found');
        });
    });
});
