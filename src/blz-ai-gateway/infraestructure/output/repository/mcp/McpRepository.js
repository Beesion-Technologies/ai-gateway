// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// 'use strict';

// const BlzDatetimes              = require('@beesionllc/commons').BlzDatetimes;
// const MongoDbDocumentRepository = require('../document/MongoDbDocumentRepository.js');

// /**
//  * McpRepository — persists MCP tools, resources and prompts.
//  *
//  * Delegates to MongoDbDocumentRepository per entity type.
//  * No technology-specific code here — the domain concept is the focus.
//  */
// module.exports = class McpRepository {

//     /**
//      * @param {object} [opts]
//      */
//     /**
//      * @param {object} [opts={}]
//      * @param {string} opts.prefix        - Collection name prefix e.g. 'McpGateway' → 'McpGatewayTools'
//      * @param {object} [opts.connection={}] - MongoDB connection config { uri, db }
//      */
//     constructor({ prefix, toolRepository, resourceRepository, promptRepository } = {}) {
//         if (!prefix) throw new Error('[McpRepository] prefix is required');
//         this._toolRepository     = toolRepository     ?? new MongoDbDocumentRepository(`${prefix}Tools`);
//         this._resourceRepository = resourceRepository ?? new MongoDbDocumentRepository(`${prefix}Resources`);
//         this._promptRepository   = promptRepository   ?? new MongoDbDocumentRepository(`${prefix}Prompts`);
//     }

//     set Connection(connection) {
//         this._toolRepository.Connection     = connection;
//         this._resourceRepository.Connection = connection;
//         this._promptRepository.Connection   = connection;
//     }

//     // ─── Tools ─────────────────────────────────────────────────────────────────

//     async getTool(name)                           { return this._toolRepository.get(name); }
//     async hasTool(name)                           { return this._toolRepository.exists(name); }
//     async deleteTool(name)                        { return this._toolRepository.remove(name); }
//     async deleteToolsByConnection(connectionName) { return this._toolRepository.deleteByConnection(connectionName); }

//     async saveTool(tool) {
//         return this._toolRepository.save({ ...tool, updatedAt: BlzDatetimes.now() });
//     }
//     async saveTools(tools = []) {
//         return this._toolRepository.saveMany(tools.map(t => ({ ...t, updatedAt: BlzDatetimes.now() })));
//     }
//     async listTools({ cursor, connection } = {}) {
//         const result = await this._toolRepository.list({ cursor, connection });
//         return { tools: result.records, nextCursor: result.nextCursor };
//     }
//     async searchTools({ connection, name, description, tags, limit = 20, offset = 0, view } = {}) {
//         return this._toolRepository.search({ connection, name, description, tags, limit, offset, view });
//     }

//     // ─── Resources ─────────────────────────────────────────────────────────────

//     async getResource(uri)                              { return this._resourceRepository.get(uri); }
//     async hasResource(uri)                              { return this._resourceRepository.exists(uri); }
//     async deleteResource(uri)                           { return this._resourceRepository.remove(uri); }
//     async deleteResourcesByConnection(connectionName)   { return this._resourceRepository.deleteByConnection(connectionName); }

//     async saveResource(resource) {
//         return this._resourceRepository.save({ ...resource, updatedAt: BlzDatetimes.now() });
//     }
//     async saveResources(resources = []) {
//         return this._resourceRepository.saveMany(resources.map(r => ({ ...r, updatedAt: BlzDatetimes.now() })));
//     }
//     async listResources({ cursor, connection } = {}) {
//         const result = await this._resourceRepository.list({ cursor, connection });
//         return { resources: result.records, nextCursor: result.nextCursor };
//     }
//     async searchResources({ connection, name, description, tags, limit = 20, offset = 0, view } = {}) {
//         return this._resourceRepository.search({ connection, name, description, tags, limit, offset, view });
//     }

//     // ─── Prompts ───────────────────────────────────────────────────────────────

//     async getPrompt(name)                          { return this._promptRepository.get(name); }
//     async hasPrompt(name)                          { return this._promptRepository.exists(name); }
//     async deletePrompt(name)                       { return this._promptRepository.remove(name); }
//     async deletePromptsByConnection(connectionName){ return this._promptRepository.deleteByConnection(connectionName); }

//     async savePrompt(prompt) {
//         const { build: _, ...persistable } = prompt; // strip runtime-only fn
//         return this._promptRepository.save({ ...persistable, updatedAt: BlzDatetimes.now() });
//     }
//     async savePrompts(prompts = []) {
//         const persistable = prompts.map(p => { const { build: _, ...rest } = p; return { ...rest, updatedAt: BlzDatetimes.now() }; });
//         return this._promptRepository.saveMany(persistable);
//     }
//     async listPrompts({ cursor, connection } = {}) {
//         const result = await this._promptRepository.list({ cursor, connection });
//         return { prompts: result.records, nextCursor: result.nextCursor };
//     }
//     async searchPrompts({ connection, name, description, tags, limit = 20, offset = 0, view } = {}) {
//         return this._promptRepository.search({ connection, name, description, tags, limit, offset, view });
//     }
// };