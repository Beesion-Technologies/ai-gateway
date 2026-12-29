// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * LikeMatcher — translates a SQL LIKE-style pattern (a '%' wildcard allowed only
 * at the start and/or end of the pattern) into a Mongo-compatible regex, or into
 * a plain-JS predicate for in-memory filtering. No wildcard means an exact,
 * case-insensitive match.
 */
module.exports = class LikeMatcher {

    /**
     * @param {string} pattern - e.g. 'abc', '%abc', 'abc%', '%abc%'.
     * @returns {{ source: string, options: string }} Mongo-compatible regex parts.
     */
    static toMongoRegex(pattern) {
        const { core, anchorStart, anchorEnd } = LikeMatcher._parse(pattern);
        const escaped = LikeMatcher._escape(core);
        const source = `${anchorStart ? '^' : ''}${escaped}${anchorEnd ? '$' : ''}`;
        return { source, options: 'i' };
    }

    /**
     * @param {string} pattern
     * @returns {(value: string) => boolean}
     */
    static toPredicate(pattern) {
        const { source, options } = LikeMatcher.toMongoRegex(pattern);
        const regex = new RegExp(source, options);
        return (value) => typeof value === 'string' && regex.test(value);
    }

    static _parse(pattern) {
        const anchorStart = !pattern.startsWith('%');
        const anchorEnd = !pattern.endsWith('%');
        let core = pattern;
        if (!anchorStart) core = core.slice(1);
        if (!anchorEnd) core = core.slice(0, -1);
        return { core, anchorStart, anchorEnd };
    }

    static _escape(value) {
        return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
};
