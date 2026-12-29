// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IAccountRepository = require('../../../../application/ports/persistence/IAccountRepository.js');

/**
 * MemoryAccountRepository — in-memory implementation of IAccountRepository.
 * Suitable for dev and unit tests.
 */
class MemoryAccountRepository extends IAccountRepository {

    constructor() {
        super();
        this._accounts = new Map();
        this._seq = 0;
    }

    set Connection(_) {}
    _id() { return `mem-account-${Date.now()}-${++this._seq}`; }

    async create(tenantId, name) {
        const created = new Date().toISOString();
        const account = { id: this._id(), tenantId, name, users: [], createdAt: created, updatedAt: created };
        this._accounts.set(account.id, account);
        return this._clone(account);
    }

    async get(id) {
        const account = this._accounts.get(id);
        if (!account) throw new Error(`account with id ${id} not found`);
        return this._clone(account);
    }

    async listByTenant(tenantId) {
        return [...this._accounts.values()].filter(a => a.tenantId === tenantId).map(a => this._clone(a));
    }

    async getByUsername(username) {
        const account = [...this._accounts.values()].find(a => a.users.some(u => u.username === username));
        return account ? this._clone(account) : null;
    }

    async getByApiKeyHash(hash) {
        const account = [...this._accounts.values()].find(a => a.users.some(u => u.apikeyHash === hash
            || (u.apikeys ?? []).some(k => k.hash === hash || (k.previous ?? []).some(p => p.hash === hash))));
        return account ? this._clone(account) : null;
    }

    async remove(id) {
        await this.get(id);
        this._accounts.delete(id);
    }

    async addUser(accountId, username, apikeyHash, apikeyEncrypted = null) {
        const account = await this.get(accountId);
        const existing = account.users.find(u => u.username === username);
        if (existing) Object.assign(existing, { apikeyHash, apikeyEncrypted });
        else account.users.push({ username, apikeyHash, apikeyEncrypted });
        account.updatedAt = new Date().toISOString();
        this._accounts.set(accountId, account);
        return this._clone(account);
    }

    async setUserRoles(accountId, username, roles) {
        const account = await this.get(accountId);
        const user = account.users.find(u => u.username === username);
        if (!user) throw Object.assign(new Error(`user "${username}" not found`), { httpStatus: 404, code: 'USER_NOT_FOUND' });
        user.roles = [...roles];
        account.updatedAt = new Date().toISOString();
        this._accounts.set(accountId, account);
        return this._clone(account);
    }

    async addUserApiKey(accountId, username, key) {
        const account = await this.get(accountId);
        const user = account.users.find(u => u.username === username);
        if (!user) throw Object.assign(new Error(`user "${username}" not found`), { httpStatus: 404, code: 'USER_NOT_FOUND' });
        (user.apikeys ??= []).push(structuredClone(key));
        account.updatedAt = new Date().toISOString();
        this._accounts.set(accountId, account);
    }

    async updateUserApiKey(accountId, username, keyId, patch) {
        const account = await this.get(accountId);
        const key = account.users.find(u => u.username === username)?.apikeys?.find(k => k.id === keyId);
        if (!key) return;
        Object.assign(key, structuredClone(patch));
        this._accounts.set(accountId, account);
    }

    async removeUser(accountId, username) {
        const account = await this.get(accountId);
        account.users = account.users.filter(u => u.username !== username);
        account.updatedAt = new Date().toISOString();
        this._accounts.set(accountId, account);
        return this._clone(account);
    }

    async setLlmLimits(accountId, adapterId, limits) {
        const account = await this.get(accountId);
        const llmLimits = { ...(account.llmLimits ?? {}) };
        if (limits) llmLimits[adapterId] = structuredClone(limits);
        else delete llmLimits[adapterId];
        account.llmLimits = llmLimits;
        account.updatedAt = new Date().toISOString();
        this._accounts.set(accountId, account);
        return this._clone(account);
    }

    _clone(account) {
        return { ...account, users: account.users.map(u => ({ ...u })), ...(account.llmLimits ? { llmLimits: structuredClone(account.llmLimits) } : {}) };
    }
}

module.exports = MemoryAccountRepository;
