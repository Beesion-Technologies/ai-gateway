// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const ForbiddenError = require('../../helper/ForbiddenError.js');
const log = require('../../helper/Log.js').get('Privacy');

/**
 * PrivacyService — right to erasure for one user, across every gateway store
 * that keeps per-user data:
 *   conversations (including soft-deleted ones), their exchanges and exchange traces → deleted
 *   task traces and Secure Data vaults of those tasks                             → deleted
 *   usage records → anonymized (username → deleted:<hash>, content dropped): token and cost
 *                   totals stay right (decision D12)
 *   personal API keys → revoked; the user → removed from their Account
 * The result has counts only. The audit trail records the operation (AuditedFacade).
 */
module.exports = class PrivacyService {

    constructor({ conversationRepository, exchangeRepository, exchangeTraceRepository = null, traceRepository = null, vaultRepository = null,
        usageRepository = null, accountService = null, adminRoles = null, salt = '', conversationMemory = null }) {
        Object.assign(this, { _conv: conversationRepository, _exch: exchangeRepository, _exchTraces: exchangeTraceRepository, _traces: traceRepository,
            _vault: vaultRepository, _usage: usageRepository, _accounts: accountService, _salt: salt, _memory: conversationMemory });
        this._adminRoles = adminRoles?.length ? new Set(adminRoles) : null;
    }

    /** Stable, non-reversible alias for a username (the same user always maps to the same alias). */
    alias(username) {
        return `deleted:${crypto.createHash('sha256').update(`${this._salt}:${username}`).digest('hex').slice(0, 16)}`;
    }

    _assertAdmin(metadata, what) {
        if (this._adminRoles && !(metadata?.origin?.roles ?? []).some(r => this._adminRoles.has(r))) {
            throw new ForbiddenError(`only security.privacyAdminRoles can ${what}`, 'PRIVACY_FORBIDDEN');
        }
    }

    /**
     * The erasures done, newest first, from the audit trail (security.privacyAdminRoles): who erased,
     * when, the outcome and where the user was (Account, Tenant), each user by alias. With `username`
     * only that user's (its alias is computed, the name is not stored): answers "was this user erased?".
     */
    async erasures(audit, { username = null, limit = 100, offset = 0 } = {}, metadata = {}) {
        this._assertAdmin(metadata, 'list erasures');
        const alias = username ? this.alias(String(username)) : null;
        const page = await audit.queryTrusted({ action: 'privacyEraseUser', ...(alias ? { resourceId: alias } : {}), limit, offset });
        const erasures = (page.events ?? []).map(e => ({
            id: e.id, timestamp: e.timestamp, alias: e.resource?.id ?? null, outcome: e.outcome, errorCode: e.errorCode ?? null,
            erasedBy: e.actor?.username ?? null, erasedByTenantId: e.actor?.tenantId ?? null,
            accountId: e.before?.accountId ?? null, accountName: e.before?.accountName ?? null, tenantId: e.before?.tenantId ?? null,
        }));
        return { ...(alias ? { alias, erased: erasures.some(x => x.outcome === 'ok') } : {}), erasures, total: page.total ?? erasures.length };
    }

    async eraseUser(username, metadata = {}) {
        this._assertAdmin(metadata, 'erase a user');
        if (typeof username !== 'string' || !username) throw Object.assign(new Error('username is required'), { httpStatus: 400, code: 'INVALID_PRIVACY_REQUEST' });
        const result = { username: this.alias(username), conversationsDeleted: 0, exchangesDeleted: 0, tracesDeleted: 0, vaultsDeleted: 0, usageAnonymized: null, apiKeysRevoked: 0, removedFromAccount: false };

        const conversations = await this._conv.list({ createdBy: username });
        const taskIds = new Set();
        for (const conv of conversations ?? []) {
            for (const t of (await this._exchTraces?.listByConversationId?.(conv.id)) ?? []) {
                if (t.taskId) taskIds.add(t.taskId);
                await this._exchTraces.remove(t.exchangeId).catch(() => {});
            }
            result.exchangesDeleted += (await this._exch.purgeByConversation(conv.id)) ?? 0;
            await this._conv.purge(conv.id);
            result.conversationsDeleted++;
        }
        for (const taskId of taskIds) {
            if (this._traces) { await this._traces.delete(taskId).catch(() => {}); result.tracesDeleted++; }
            if (this._vault) { await this._vault.delete(taskId).catch(() => {}); result.vaultsDeleted++; }
        }
        if (this._memory) {
            const erased = await this._memory.eraseUser(username, this._vault);
            result.memoryMessagesDeleted = erased.messages;
            result.vaultsDeleted += erased.vaults;
        }
        if (this._usage?.anonymizeUser) result.usageAnonymized = await this._usage.anonymizeUser(username, result.username);

        const account = this._accounts ? await this._accounts.getByUsername(username).catch(() => null) : null;
        if (account) {
            for (const key of (await this._accounts.listApiKeys(account.id, username).catch(() => [])) ?? []) {
                if (key.status !== 'revoked') { await this._accounts.revokeApiKey(account.id, username, key.id).catch(() => {}); result.apiKeysRevoked++; }
            }
            await this._accounts.removeUser(account.id, username);
            result.removedFromAccount = true;
        }
        log.info('user erased', { privacy: { ...result } });
        return result;
    }
};
