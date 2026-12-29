// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { getPath, isEmpty, isoDay } = require('./ToolPaths.js');

/**
 * Guards of a tool policy: what the gateway checks before a tool runs, whatever the model (or
 * the client) says.
 *
 *   { arg | path, <op>: <operand>, message }
 *   ops: eq ne lt lte gt gte · in / notIn (a list, or { path: 'results.x.options[].id' }) · matches · exists
 *   operand: a literal, { path: '…' } or { today: 10 } (today + 10 days)
 * A guard whose data is missing FAILS: a rule that can't be checked is not met.
 */
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const OPS = {
    eq: (a, b) => String(a) === String(b),
    ne: (a, b) => String(a) !== String(b),
    lt: (a, b) => a < b, lte: (a, b) => a <= b, gt: (a, b) => a > b, gte: (a, b) => a >= b,
};

function operand(op, data, timeZone) {
    if (op && typeof op === 'object' && !Array.isArray(op)) {
        if ('path' in op) return getPath(data, op.path);
        if ('today' in op) return isoDay(Number(op.today) || 0, data.now, timeZone);
    }
    return op;
}

function comparable(l, r) {
    if (typeof l === 'string' && typeof r === 'string' && ISO_DAY.test(l) && ISO_DAY.test(r)) return [l, r];
    const a = Number(l); const b = Number(r);
    return Number.isFinite(a) && Number.isFinite(b) && l !== '' && r !== '' ? [a, b] : [NaN, NaN];
}

function evaluateGuards(guards, data, { timeZone } = {}) {
    const failures = [];
    for (const g of guards ?? []) {
        const left = g.arg !== undefined ? data.args?.[g.arg] : getPath(data, g.path);
        const label = g.arg !== undefined ? g.arg : g.path;
        const fail = (why) => failures.push(g.message || `${label}: ${why}`);
        if ('exists' in g) {
            if (!isEmpty(left) !== (g.exists === true)) fail(g.exists ? 'is required' : 'must not be present');
            continue;
        }
        for (const op of Object.keys(OPS)) {
            if (!(op in g)) continue;
            const right = operand(g[op], data, timeZone);
            if (isEmpty(left) || isEmpty(right)) { fail('cannot be verified'); continue; }
            const [a, b] = comparable(left, right);
            const ok = op === 'eq' || op === 'ne' ? OPS[op](left, right) : OPS[op](a, b);
            if (!ok) fail(`does not satisfy ${op}`);
        }
        for (const op of ['in', 'notIn']) {
            if (!(op in g)) continue;
            const list = operand(g[op], data, timeZone);
            if (!Array.isArray(list) || !list.length) { fail('there is nothing to check it against'); continue; }
            if (list.map(String).includes(String(left)) !== (op === 'in')) fail(op === 'in' ? 'is not an allowed value' : 'is a forbidden value');
        }
        if ('matches' in g && !(typeof left === 'string' && new RegExp(g.matches).test(left))) fail('has an invalid format');
    }
    return [...new Set(failures)];
}

const KNOWN_OPS = ['arg', 'path', 'message', 'exists', 'in', 'notIn', 'matches', ...Object.keys(OPS)];

/** Validates guard definitions at startup. */
function validateGuards(guards, where) {
    if (guards === undefined) return [];
    if (!Array.isArray(guards)) throw new Error(`${where}.guards must be a list`);
    guards.forEach((g, i) => {
        if (!g || (g.arg === undefined && g.path === undefined)) throw new Error(`${where}.guards[${i}] needs arg or path`);
        const ops = Object.keys(g).filter(k => !['arg', 'path', 'message'].includes(k));
        if (!ops.length) throw new Error(`${where}.guards[${i}] has no condition`);
        for (const k of ops) if (!KNOWN_OPS.includes(k)) throw new Error(`${where}.guards[${i}]: unknown condition "${k}"`);
        if ('matches' in g) new RegExp(g.matches); // throws on an invalid pattern
    });
    return guards;
}

module.exports = { evaluateGuards, validateGuards };
