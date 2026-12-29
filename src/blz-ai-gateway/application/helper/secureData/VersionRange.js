// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const semver = require('semver');

function invalid(message) {
    return Object.assign(new Error(message), { httpStatus: 400, code: 'INVALID_SECURE_DATA_POLICY' });
}

/**
 * VersionRange — semantic versions of Secure Data configurations and the
 * ranges test cases are associated with (npm syntax: `1.5.2`, `~1.5.2`,
 * `^1.5.2`, `>=1.2.0 <2.0.0`, `*`). Thin wrapper over `semver`, so the rest of
 * the domain never depends on it directly.
 *
 * Prereleases (`1.6.0-beta.1`) are valid versions, but a range only matches
 * them when it names a prerelease of the same MAJOR.MINOR.PATCH (semver's
 * default: `^1.5.0` does not include `1.6.0-beta.1`, `>=1.6.0-beta.0` does).
 */
module.exports = {

    /** @returns {boolean} Whether `v` is a canonical semver (no `v` prefix, no build metadata). */
    isVersion(v) {
        return typeof v === 'string' && semver.valid(v) === v && !v.includes('+');
    },

    /** @throws 400 INVALID_SECURE_DATA_POLICY */
    assertVersion(v, what = 'version') {
        if (!module.exports.isVersion(v)) throw invalid(`${what} "${v}" is not a valid semantic version (MAJOR.MINOR.PATCH, e.g. 1.5.2 or 1.6.0-beta.1)`);
        return v;
    },

    /** @returns {boolean} */
    isRange(r) {
        return typeof r === 'string' && r.trim() !== '' && semver.validRange(r) !== null;
    },

    /** @throws 400 INVALID_SECURE_DATA_POLICY */
    assertRange(r, what = 'versions') {
        if (!module.exports.isRange(r)) throw invalid(`${what} "${r}" is not a valid version range (e.g. 1.5.2, ~1.5.2, ^1.5.2, >=1.2.0 <2.0.0, *)`);
        return r.trim();
    },

    satisfies(v, range) {
        return semver.satisfies(v, range);
    },

    /** Ascending order, for sort(). */
    compare(a, b) {
        return semver.compare(a, b);
    },

    major(v) {
        return semver.major(v);
    },

    /** @returns {string|null} The highest of `versions` in the same major line as `v`. */
    latestInMajor(versions, v) {
        const sameMajor = versions.filter(x => semver.major(x) === semver.major(v));
        return sameMajor.length ? sameMajor.sort(semver.compare).at(-1) : null;
    },

    /** @returns {string} `base` bumped (`major` | `minor` | `patch`); 1.0.0 when there is no base yet. */
    bump(base, kind) {
        if (!['major', 'minor', 'patch'].includes(kind)) throw invalid(`bump "${kind}" must be major, minor or patch`);
        if (!base) return '1.0.0';
        return semver.inc(base, kind);
    },
};
