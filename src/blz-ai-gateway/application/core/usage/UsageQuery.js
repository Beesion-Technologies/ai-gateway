// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * UsageQuery — validation and paging helpers shared by every IUsageRepository.
 */

const FILTER_FIELDS = ['username', 'accountId', 'tenantId', 'credentialId', 'adapterId', 'model', 'status', 'route', 'taskId', 'correlationId', 'agentName', 'sessionId', 'providerSessionId'];
const DEFAULT_LIMIT = 100;
const STATUSES = ['ok', 'error', 'rejected', 'aborted'];
const MAX_LIMIT = 1000;

function badRequest(message) {
    return Object.assign(new Error(message), { httpStatus: 400, code: 'INVALID_USAGE_QUERY' });
}

function isoOrNull(value, name) {
    if (value === undefined || value === null || value === '') return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw badRequest(`"${name}" must be an ISO date`);
    return date.toISOString();
}

module.exports = {
    FILTER_FIELDS,
    MAX_LIMIT,

    /** Filters beyond equality on FILTER_FIELDS (statusIn, sessionIdPrefix, internal), for in-memory matching. */
    matchesExtra(r, filter) {
        if (filter.statusIn && !filter.statusIn.includes(r.status)) return false;
        if (filter.sessionIdPrefix && !String(r.sessionId ?? '').startsWith(filter.sessionIdPrefix)) return false;
        if (filter.internal !== undefined && (r.internal === true) !== filter.internal) return false;
        return true;
    },

    /**
     * @param {object} [raw]
     * @returns {{ from: string|null, to: string|null, limit: number, cursor: {timestamp: string, id: string}|null, [field]: string }}
     */
    normalize(raw = {}) {
        const filter = { from: isoOrNull(raw.from, 'from'), to: isoOrNull(raw.to, 'to') };
        for (const field of FILTER_FIELDS) {
            const value = raw[field];
            if (value === undefined || value === null || value === '') continue;
            if (field === 'status' && (Array.isArray(value) || String(value).includes(','))) {
                // Several statuses (e.g. error,rejected): statusIn.
                const list = (Array.isArray(value) ? value : String(value).split(',')).map(v => String(v).trim()).filter(Boolean);
                if (!list.length || list.some(v => !STATUSES.includes(v))) throw badRequest(`"status" values must be among ${STATUSES.join(', ')}`);
                filter.statusIn = list;
                continue;
            }
            if (typeof value !== 'string') throw badRequest(`"${field}" must be a string`);
            filter[field] = value;
        }
        if (Array.isArray(raw.statusIn) && !filter.statusIn) {
            if (!raw.statusIn.length || raw.statusIn.some(v => !STATUSES.includes(v))) throw badRequest(`"status" values must be among ${STATUSES.join(', ')}`);
            filter.statusIn = [...raw.statusIn];
        }
        if (raw.sessionIdPrefix !== undefined && raw.sessionIdPrefix !== null && raw.sessionIdPrefix !== '') {
            if (typeof raw.sessionIdPrefix !== 'string' || raw.sessionIdPrefix.length > 128) throw badRequest('"sessionIdPrefix" must be a string (≤ 128)');
            filter.sessionIdPrefix = raw.sessionIdPrefix;
        }
        // internal: boolean filter ('true'/'false' in a query string). false also matches records
        // written before the field existed.
        if (raw.internal !== undefined && raw.internal !== null && raw.internal !== '') {
            if (raw.internal === true || raw.internal === 'true') filter.internal = true;
            else if (raw.internal === false || raw.internal === 'false') filter.internal = false;
            else throw badRequest('"internal" must be true or false');
        }
        const limit = raw.limit === undefined ? DEFAULT_LIMIT : Number(raw.limit);
        if (!Number.isInteger(limit) || limit < 1) throw badRequest('"limit" must be a positive integer');
        filter.limit = Math.min(limit, MAX_LIMIT);
        filter.cursor = raw.cursor ? module.exports.decodeCursor(raw.cursor) : null;
        return filter;
    },

    /** Opaque cursor = the last record of a page (newest-first order). */
    encodeCursor(record) {
        return Buffer.from(JSON.stringify({ t: record.timestamp, i: record.id })).toString('base64url');
    },

    decodeCursor(cursor) {
        try {
            const { t, i } = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
            if (typeof t !== 'string' || typeof i !== 'string') throw new Error();
            return { timestamp: t, id: i };
        } catch {
            throw badRequest('"cursor" is invalid');
        }
    },

    /** Newest first; ties broken by id (descending), the order cursors rely on. */
    compare(a, b) {
        if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? 1 : -1;
        if (a.id === b.id) return 0;
        return a.id < b.id ? 1 : -1;
    },
};
