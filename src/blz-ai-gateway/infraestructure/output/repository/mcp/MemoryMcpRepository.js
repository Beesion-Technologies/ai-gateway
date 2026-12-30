// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const MemoryDocumentRepository = require('../document/MemoryDocumentRepository.js');

/**
 * MemoryMcpRepository — in-memory implementation of the McpRepository interface.
 *
 * Drop-in replacement for McpRepository when no persistence infrastructure
 * is available (e.g. GatewayClient, tests).
 *
 * Delegates to MemoryDocumentRepository per entity type.
 */
module.exports = class MemoryMcpRepository {

    constructor() {
        this._toolRepository     = new MemoryDocumentRepository();
        this._resourceRepository = new MemoryDocumentRepository();
        this._promptRepository   = new MemoryDocumentRepository();
    }

    set Connection(_) {}

    // ─── Tools ─────────────────────────────────────────────────────────────────

    async getTool(name)                           { return this._toolRepository.get(name); }
    async hasTool(name)                           { return this._toolRepository.exists(name); }
    async deleteTool(name)                        { return this._toolRepository.remove(name); }
    async deleteToolsByConnection(connectionName) { return this._toolRepository.deleteByConnection(connectionName); }
    /** Every stored tool of a connection, disabled and deleted included (one query). */
    async listToolsByConnection(connectionName)   { return this._toolRepository.findByConnection(connectionName); }
    /** Names of the tools in use (not deleted nor disabled), sorted. */
    async listToolNames({ connection, domains } = {}) { return this._toolRepository.listNames({ connection, domains }); }
    async getTools(names = [], opts)              { return this._toolRepository.getMany(names, opts); }

    async saveTool(tool) {
        return this._toolRepository.save(tool);
    }
    async saveTools(tools = []) {
        return this._toolRepository.saveMany(tools);
    }
    async listTools({ cursor, connection, domains } = {}) {
        const result = await this._toolRepository.list({ cursor, connection, domains });
        return { tools: result.records, nextCursor: result.nextCursor };
    }
    async searchTools({ connection, name, names, description, tags, domains, limit = 20, offset = 0, view } = {}) {
        return this._toolRepository.search({ connection, name, names, description, tags, domains, limit, offset, view });
    }

    // ─── Resources ─────────────────────────────────────────────────────────────

    async getResource(uri)                            { return this._resourceRepository.getByUri(uri); }
    async hasResource(uri)                            { return !!(await this.getResource(uri)); }
    async deleteResource(uri) {
        const resource = await this.getResource(uri);
        if (resource) return this._resourceRepository.remove(resource.name);
    }
    async deleteResourcesByConnection(connectionName) { return this._resourceRepository.deleteByConnection(connectionName); }

    async saveResource(resource) {
        return this._resourceRepository.save(resource);
    }
    async saveResources(resources = []) {
        return this._resourceRepository.saveMany(resources);
    }
    async listResources({ cursor, connection, domains } = {}) {
        const result = await this._resourceRepository.list({ cursor, connection, domains });
        return { resources: result.records, nextCursor: result.nextCursor };
    }
    async searchResources({ connection, name, description, tags, domains, limit = 20, offset = 0, view } = {}) {
        return this._resourceRepository.search({ connection, name, description, tags, domains, limit, offset, view });
    }

    // ─── Prompts ───────────────────────────────────────────────────────────────

    async getPrompt(name)                           { return this._promptRepository.get(name); }
    async hasPrompt(name)                           { return this._promptRepository.exists(name); }
    async deletePrompt(name)                        { return this._promptRepository.remove(name); }
    async deletePromptsByConnection(connectionName) { return this._promptRepository.deleteByConnection(connectionName); }

    async savePrompt(prompt) {
        const { build: _, ...persistable } = prompt;
        return this._promptRepository.save(persistable);
    }
    async savePrompts(prompts = []) {
        const persistable = prompts.map(p => { const { build: _, ...rest } = p; return rest; });
        return this._promptRepository.saveMany(persistable);
    }
    async listPrompts({ cursor, connection, domains } = {}) {
        const result = await this._promptRepository.list({ cursor, connection, domains });
        return { prompts: result.records, nextCursor: result.nextCursor };
    }
    async searchPrompts({ connection, name, description, tags, domains, limit = 20, offset = 0, view } = {}) {
        return this._promptRepository.search({ connection, name, description, tags, domains, limit, offset, view });
    }
};