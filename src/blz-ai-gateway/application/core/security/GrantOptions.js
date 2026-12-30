// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/** 'crm__getBill' → 'crm__*' : every tool of a connection, every skill of an agent. */
const byPrefix = (name) => (name.includes('__') ? `${name.split('__')[0]}__*` : null);
/** 'claude-sonnet-5' → 'claude-*' : a family, new versions included. */
const byFamily = (name) => (name.includes('-') ? `${name.split('-')[0]}-*` : null);

const PATTERN = { tools: byPrefix, skills: byPrefix, models: byFamily };

/**
 * What can be chosen for one kind of grant: patterns first, then the names, then the values already
 * saved that are in neither (a removed tool, a hand-written pattern), so that editing keeps them.
 *
 * @param {string} kind
 * @param {string[]} names  - What exists today.
 * @param {string[]} [saved=[]]
 * @param {{ patterns?: boolean }} [opts] - false: names only, e.g. to pick what to check.
 * @returns {string[]} Without repeats.
 */
function grantOptions(kind, names, saved = [], { patterns: withPatterns = true } = {}) {
    const sorted = [...new Set(names.filter(Boolean))].sort();
    const patterns = !withPatterns ? [] : ['*', ...sorted.map(PATTERN[kind] ?? (() => null)).filter(Boolean)];
    return [...new Set([...patterns, ...sorted, ...saved])];
}

module.exports = { grantOptions };
