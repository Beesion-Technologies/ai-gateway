// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * IPromptRepository — versioned prompt templates. One record per prompt:
 * { name, description, versions: [{ version, messages, variables, defaults, notes, createdBy, createdAt }], labels: { production: '1.2.0' }, updatedAt }.
 * Versions are immutable (append only); labels move.
 */
module.exports = class IPromptRepository {
    async list() { throw new Error('not implemented'); }
    async get(name) { throw new Error('not implemented'); }
    /** Appends a version; fails (409) if that version already exists. Creates the prompt when missing. */
    async addVersion(name, version, { description } = {}) { throw new Error('not implemented'); }
    async setLabel(name, label, version) { throw new Error('not implemented'); }
    async removeLabel(name, label) { throw new Error('not implemented'); }
};
