// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * RateLimitRule — a per-consumer rate limit (token bucket).
 *
 *   rateLimits:
 *     failMode: open                 # open: bucket store down → call allowed | closed → 503
 *     rules:
 *       - { scope: tenant, rpm: 600, tpm: 2000000 }   # each tenant
 *       - { scope: tenant, id: acme, rpm: 1200 }      # overrides the generic tenant rule for acme
 *       - { scope: user, rpm: 60, tpm: 200000 }
 *       - { scope: credential, rpm: 60 }
 *       - { scope: global, rpm: 5000 }
 *
 * rpm: requests per minute — tpm: tokens per minute (estimated before the call,
 * reconciled with the real usage after). Buckets refill continuously, so a
 * consumer can burst up to the limit and then keeps the steady rate.
 */
const SCOPES = ['global', 'tenant', 'account', 'user', 'credential', 'agent'];
const FIELD = { tenant: 'tenantId', account: 'accountId', user: 'username', credential: 'credentialId', agent: 'agentName' };

function invalid(message) {
    return new Error(`[rateLimits] invalid rule: ${message}`);
}

module.exports = {
    SCOPES,

    /** Validates the `rateLimits.rules` config list. Throws at build time. */
    normalize(rules = []) {
        if (!Array.isArray(rules)) throw invalid('rateLimits.rules must be a list');
        return rules.map((raw, i) => {
            const where = `#${i + 1}`;
            if (!SCOPES.includes(raw?.scope)) throw invalid(`${where} scope must be one of ${SCOPES.join(', ')}`);
            if (raw.scope === 'global' && raw.id !== undefined) throw invalid(`${where} a global rule has no id`);
            for (const f of ['rpm', 'tpm']) {
                if (raw[f] !== undefined && (!Number.isInteger(raw[f]) || raw[f] <= 0)) throw invalid(`${where} ${f} must be a positive integer`);
            }
            if (raw.rpm === undefined && raw.tpm === undefined) throw invalid(`${where} needs rpm and/or tpm`);
            return { scope: raw.scope, id: raw.id ?? null, rpm: raw.rpm ?? null, tpm: raw.tpm ?? null };
        });
    },

    /**
     * Rules that apply to a caller: per scope, the one with this caller's id if any, else the
     * generic one (no id). @returns {{ rule, scopeValue }[]}
     */
    applicable(rules, who) {
        const out = [];
        for (const scope of SCOPES) {
            const value = scope === 'global' ? '*' : (who?.[FIELD[scope]] ?? null);
            if (value === null) continue;
            const ofScope = rules.filter(r => r.scope === scope);
            const rule = ofScope.find(r => r.id === value) ?? ofScope.find(r => r.id === null);
            if (rule) out.push({ rule, scopeValue: value });
        }
        return out;
    },
};
