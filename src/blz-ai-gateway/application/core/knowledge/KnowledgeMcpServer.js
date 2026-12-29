// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * KnowledgeMcpServer — KnowledgeService as an MCP server living inside the gateway,
 * reached through the `inprocess` transport (McpInProcessClient). Registered
 * as the connection `knowledge`, so its tools go through McpGateway like any other:
 * role authorization (`isToolAllowed`), domains, traces, guardrails on tool results,
 * credential scopes. Each call carries the caller's metadata → their Tenant's collections.
 */
const TOOLS = [
    {
        name: 'knowledge_search',
        description: 'Searches a knowledge collection of your organization and returns the most relevant passages, best first. Use it to ground answers in internal documents.',
        inputSchema: {
            type: 'object',
            required: ['collection', 'query'],
            properties: {
                collection: { type: 'string', description: 'Collection name' },
                query: { type: 'string', description: 'What to look for, in natural language' },
                k: { type: 'integer', minimum: 1, maximum: 50, description: 'How many passages (default 5)' },
            },
        },
        annotations: { readOnlyHint: true },
    },
    {
        name: 'knowledge_list',
        description: 'Lists the knowledge collections of your organization (with their size), or the documents of one collection (id, title, chunks).',
        inputSchema: {
            type: 'object',
            properties: { collection: { type: 'string', description: 'Collection name; omit it to list the collections' } },
        },
        annotations: { readOnlyHint: true },
    },
    {
        name: 'knowledge_ingest',
        description: 'Adds or replaces documents (plain text or markdown) in a knowledge collection of your organization.',
        inputSchema: {
            type: 'object',
            required: ['collection', 'documents'],
            properties: {
                collection: { type: 'string' },
                documents: {
                    type: 'array', minItems: 1, maxItems: 100,
                    items: {
                        type: 'object', required: ['text'],
                        properties: { id: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' }, metadata: { type: 'object' } },
                    },
                },
            },
        },
    },
    {
        name: 'knowledge_delete',
        description: 'Deletes one document (documentId) or a whole knowledge collection of your organization.',
        inputSchema: {
            type: 'object',
            required: ['collection'],
            properties: { collection: { type: 'string' }, documentId: { type: 'string' } },
        },
        annotations: { destructiveHint: true },
    },
];

module.exports = class KnowledgeMcpServer {

    constructor(knowledgeService) {
        this._knowledge = knowledgeService;
    }

    listTools() {
        return { tools: TOOLS };
    }

    /** @returns {Promise<{ content: object[], structuredContent?: object, isError?: boolean }>} an MCP tool result */
    async callTool(name, args = {}, metadata = {}) {
        try {
            let result;
            if (name === 'knowledge_search') {
                result = await this._knowledge.search(args, metadata);
                const text = result.results.length
                    ? result.results.map((r, i) => `[${i + 1}] ${r.title ?? r.docId} (score ${r.score})\n${r.text}`).join('\n\n---\n\n')
                    : 'No relevant passages found.';
                return { content: [{ type: 'text', text }], structuredContent: result };
            }
            if (name === 'knowledge_list') {
                result = await this._knowledge.list(args, metadata);
                const text = result.collections
                    ? (result.collections.length ? result.collections.map(c => `${c.name} (${c.chunks} chunks)`).join('\n') : 'No collections.')
                    : (result.documents.length ? result.documents.map(d => `${d.id}${d.title ? ` — ${d.title}` : ''} (${d.chunks} chunks)`).join('\n') : 'No documents.')
                        + (result.truncated ? '\n(truncated)' : '');
                return { content: [{ type: 'text', text }], structuredContent: result };
            }
            if (name === 'knowledge_ingest') result = await this._knowledge.ingest(args, metadata);
            else if (name === 'knowledge_delete') result = await this._knowledge.remove(args, metadata);
            else return { isError: true, content: [{ type: 'text', text: `Unknown tool ${name}` }] };
            return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
        } catch (err) {
            // Gateway rejections of the embedding call (quota, Secure Data BLOCK…) keep their status.
            return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }], _meta: { code: err.code ?? null, httpStatus: err.httpStatus ?? null } };
        }
    }
};
