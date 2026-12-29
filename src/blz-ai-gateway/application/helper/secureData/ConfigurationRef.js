// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const VersionRange = require('./VersionRange.js');

// A display name ("Default", "Demo Brasil"): up to 64 characters, no leading/trailing
// spaces, no control characters and none of the separators the gateway uses in keys
// and references — "@" (name@version), "/" (paths) and "#" (test keys).
const NAME = /^(?=.{1,64}$)[^@/#\s\p{Cc}](?:[^@/#\p{Cc}]*[^@/#\s\p{Cc}])?$/u;

function invalid(message) {
    return Object.assign(new Error(message), { httpStatus: 400, code: 'INVALID_SECURE_DATA_POLICY' });
}

/**
 * ConfigurationRef — a reference to a Secure Data configuration:
 *   `empresa-x-brasil@1.5.2`  → { configuration, version }   (what a Tenant / the default is assigned)
 *   `empresa-x-brasil@^1.5.2` → { configuration, range }     (what a test case applies to)
 * Also accepts the object forms.
 */
module.exports = {

    NAME,

    /** @throws 400 if `name` isn't a valid configuration name. */
    assertName(name) {
        if (typeof name !== 'string' || !NAME.test(name)) {
            throw invalid(`configuration name "${name}" is invalid (up to 64 characters, no "@", "/" or "#", no leading/trailing spaces)`);
        }
        return name;
    },

    /**
     * @param {string|{ configuration: string, version: string }} ref
     * @returns {{ configuration: string, version: string }}
     * @throws 400 on a malformed reference.
     */
    parseVersion(ref) {
        const { configuration, rest } = module.exports._split(ref, 'version');
        return { configuration: module.exports.assertName(configuration), version: VersionRange.assertVersion(rest) };
    },

    /**
     * @param {string|{ configuration: string, range?: string, versions?: string }} ref
     * @returns {{ configuration: string, range: string }} Range defaults to `*`.
     */
    parseRange(ref) {
        const { configuration, rest } = module.exports._split(ref, 'range');
        return { configuration: module.exports.assertName(configuration), range: VersionRange.assertRange(rest ?? '*') };
    },

    format({ configuration, version, range }) {
        return `${configuration}@${version ?? range}`;
    },

    _split(ref, field) {
        if (ref && typeof ref === 'object') {
            return { configuration: ref.configuration, rest: ref[field] ?? (field === 'range' ? ref.versions : undefined) };
        }
        if (typeof ref !== 'string') throw invalid(`a configuration reference must look like "name@${field === 'version' ? '1.5.2' : '^1.5.2'}"`);
        const at = ref.lastIndexOf('@');
        return at === -1 ? { configuration: ref.trim(), rest: undefined } : { configuration: ref.slice(0, at).trim(), rest: ref.slice(at + 1).trim() };
    },
};
