// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { CredentialScope } = require('./CredentialScope.js');

const ACCESS_KINDS = Object.freeze(['models', 'tools', 'resources', 'prompts', 'skills', 'connections']);
/** Kinds the scopes of an API key can narrow. */
const SCOPED_KINDS = ['models', 'tools'];
/** Kinds that a granted MCP connection covers. */
const CONNECTION_KINDS = ['tools', 'resources', 'prompts'];
const MAX_LIMIT = 200;

const badRequest = (message, code) => Object.assign(new Error(message), { httpStatus: 400, code });

/** Validates a page request; numbers come as strings from a query string. */
function accessQuery({ kind, q, limit, offset } = {}) {
    if (!ACCESS_KINDS.includes(kind)) throw badRequest(`kind must be one of: ${ACCESS_KINDS.join(', ')}`, 'INVALID_ACCESS_KIND');
    const number = (value, fallback, min, max) => {
        if (value === undefined || value === null || value === '') return fallback;
        const n = Number(value);
        if (!Number.isInteger(n) || n < min) throw badRequest('limit and offset must be whole numbers', 'INVALID_PAGE');
        return Math.min(n, max);
    };
    return { kind, q: String(q ?? '').trim().toLowerCase(), limit: number(limit, 20, 1, MAX_LIMIT), offset: number(offset, 0, 0, Infinity) };
}

/**
 * A page of what someone may use of one kind, and why.
 *
 * @param {object}   opts
 * @param {{ name: string, description?: string, connection?: string }[]} opts.catalog - Everything that exists of the kind.
 * @param {{ role: string, permission: string, path: string[], grants: object }[]} opts.grants - AuthorizationService.explainGrants().
 * @param {(name: string, patterns: string[]) => boolean} opts.matches
 * @param {boolean}  opts.enforced - false: the gateway doesn't limit this kind by role, so all of it can be used.
 * @param {object|null} [opts.scopes] - Of the API key.
 * @param {(items: object[]) => Promise<object[]>} [opts.describe] - Adds the descriptions, when the catalog comes without
 *   them. Only asked for the items that need one: those of the page or, to search, those that can be used.
 * @param {{ kind: string, q: string, limit: number, offset: number }} opts.query - accessQuery(). `q` also searches roles and permissions.
 * @returns {Promise<{ items: { name: string, description: string|null, via: { role: string, permission: string, grant: string, viaConnection: boolean, path: string[] }[] }[], total: number }>}
 */
async function accessPage({ catalog, grants, matches, enforced, scopes = null, describe = async items => items, query: { kind, q, limit, offset } }) {
    // Stored permissions may have a kind as null.
    const cover = (name, patterns) => (patterns ?? []).includes(name) ? name : (patterns ?? []).find(p => matches(name, [p]));
    const via = ({ name, connection }) => grants.flatMap(({ role, permission, path, grants: granted }) => {
        const own = cover(name, granted[kind]);
        const grant = own ?? (connection && CONNECTION_KINDS.includes(kind) ? cover(connection, granted.connections) : undefined);
        return grant ? [{ role, permission, grant, viaConnection: !own, path }] : [];
    });
    const usable = catalog
        .filter(({ name }) => !SCOPED_KINDS.includes(kind) || CredentialScope.allows(scopes, kind, name))
        .map(item => ({ name: item.name, description: item.description ?? null, via: via(item) }))
        .filter(item => !enforced || item.via.length)
        .sort((a, b) => a.name.localeCompare(b.name));
    const page = items => items.slice(offset, offset + limit);
    if (!q) return { items: await describe(page(usable)), total: usable.length };
    const found = (await describe(usable))
        .filter(item => [item.name, item.description ?? '', ...item.via.flatMap(v => [v.role, v.permission])].some(text => text.toLowerCase().includes(q)));
    return { items: page(found), total: found.length };
}

module.exports = { accessQuery, accessPage };
