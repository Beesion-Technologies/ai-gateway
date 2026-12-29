// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Keeps the tools of the ElevenLabs agents in line with the tools of a flow.
 *
 * In ElevenLabs the tools of an agent are registered in the workspace (client
 * tools, which is how end_conversation already works: the agent calls them
 * through the conversation connection and AI Voice Gateway executes them) and
 * attached to the agent by id; they cannot be overridden per call. This module
 * computes what has to be created, updated and attached, and applies it.
 *
 * It never deletes a tool and never detaches one: it only adds and updates.
 */

const DEFAULT_RESPONSE_TIMEOUT_SECS = 20;

// What the agent does before it calls a tool: 'auto' leaves it to the agent's model (the model of
// ElevenLabs often just called the tool and the customer heard seconds of silence); 'force' makes it
// say something first ("un momento, lo registro"). The tools of a flow are actions that take seconds,
// so they are forced unless the flow's tool says otherwise (elevenlabs.preToolSpeech).
const DEFAULT_PRE_TOOL_SPEECH = 'force';

class ElevenLabsApiError extends Error {
    constructor(message, status, body) {
        super(message);
        this.name = 'ElevenLabsApiError';
        this.status = status;
        this.body = body;
    }
}

/** JSON Schema property -> the property shape of an ElevenLabs tool. */
function toElevenLabsProperty(schema = {}, key = '') {
    const type = schema.type || 'string';
    const property = { type, description: schema.description || key };

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        property.enum = schema.enum.map(String);
    }

    if (type === 'object') {
        property.required = Array.isArray(schema.required) ? schema.required : [];
        property.properties = Object.fromEntries(
            Object.entries(schema.properties || {}).map(([name, child]) => [name, toElevenLabsProperty(child, name)])
        );
    }

    if (type === 'array') {
        property.items = toElevenLabsProperty(schema.items || { type: 'string' }, `${key} item`);
    }

    return property;
}

/**
 * The tool of a flow ({ name, description, parameters (JSON Schema),
 * elevenlabs?: { responseTimeoutSecs, preToolSpeech } }) as the config of an ElevenLabs client tool.
 */
function toElevenLabsToolConfig(definition) {
    const parameters = definition.parameters || { type: 'object', properties: {} };
    const converted = toElevenLabsProperty({ ...parameters, type: 'object' }, definition.name);

    return {
        type: 'client',
        name: definition.name,
        description: definition.description || definition.name,
        expects_response: true,
        response_timeout_secs: definition.elevenlabs?.responseTimeoutSecs || DEFAULT_RESPONSE_TIMEOUT_SECS,
        pre_tool_speech: definition.elevenlabs?.preToolSpeech || DEFAULT_PRE_TOOL_SPEECH,
        parameters: {
            type: 'object',
            description: '',
            required: converted.required,
            properties: converted.properties
        }
    };
}

/** What identifies a tool config for the comparison: nothing the API adds by default. */
function comparable(config = {}) {
    const props = (properties = {}) => Object.fromEntries(Object.entries(properties).map(([name, p]) => [name, {
        type: p.type,
        description: p.description || '',
        enum: Array.isArray(p.enum) && p.enum.length > 0 ? p.enum : null,
        required: p.type === 'object' ? [...(p.required || [])].sort() : undefined,
        properties: p.type === 'object' ? props(p.properties) : undefined,
        items: p.type === 'array' && p.items ? props({ item: p.items }).item : undefined
    }]));

    return {
        type: config.type,
        name: config.name,
        description: config.description || '',
        expects_response: config.expects_response === true,
        response_timeout_secs: config.response_timeout_secs,
        pre_tool_speech: config.pre_tool_speech || 'auto',
        required: [...(config.parameters?.required || [])].sort(),
        properties: props(config.parameters?.properties)
    };
}

function sameConfig(a, b) {
    return JSON.stringify(comparable(a)) === JSON.stringify(comparable(b));
}

/**
 * @param {object} input
 * @param {Array}  input.definitions  tools of the flow
 * @param {Array}  input.existingTools  GET /v1/convai/tools -> tools
 * @param {Array}  input.agents  [{ key, agentId, toolIds: [...] }]
 * @returns {{ tools: Array<{name, action: 'create'|'update'|'unchanged', id?, config}>,
 *             agents: Array<{key, agentId, attach: string[] (tool names), missing: boolean}> }}
 */
function planSync({ definitions, existingTools = [], agents = [] }) {
    const byName = new Map(existingTools.map((tool) => [tool.tool_config?.name, tool]));

    const tools = definitions.map((definition) => {
        const config = toElevenLabsToolConfig(definition);
        const existing = byName.get(definition.name);

        if (!existing) {
            return { name: definition.name, action: 'create', config };
        }

        return {
            name: definition.name,
            id: existing.id,
            action: sameConfig(existing.tool_config, config) ? 'unchanged' : 'update',
            config
        };
    });

    const plannedAgents = agents.map((agent) => {
        const attached = new Set(agent.toolIds || []);
        const attach = tools
            .filter((tool) => !tool.id || !attached.has(tool.id))
            .map((tool) => tool.name);

        return { ...agent, attach };
    });

    return { tools, agents: plannedAgents };
}

function createClient({ apiKey, apiUrl = 'https://api.elevenlabs.io', fetchImpl = fetch, timeoutMs = 10000 }) {
    async function request(method, path, body) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);

        try {
            const response = await fetchImpl(`${apiUrl.replace(/\/+$/, '')}${path}`, {
                method,
                headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json' },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: controller.signal
            });
            const text = await response.text();
            let parsed;

            try {
                parsed = text ? JSON.parse(text) : {};
            } catch {
                parsed = { raw: text };
            }

            if (!response.ok) {
                const detail = parsed?.detail?.message || parsed?.detail?.status || parsed?.detail || text;

                throw new ElevenLabsApiError(
                    `ElevenLabs ${method} ${path} answered ${response.status}: ${String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 300)}`,
                    response.status,
                    parsed
                );
            }

            return parsed;
        } finally {
            clearTimeout(timer);
        }
    }

    return {
        listTools: async () => (await request('GET', '/v1/convai/tools')).tools || [],
        createTool: (config) => request('POST', '/v1/convai/tools', { tool_config: config }),
        updateTool: (id, config) => request('PATCH', `/v1/convai/tools/${encodeURIComponent(id)}`, { tool_config: config }),
        getAgent: (agentId) => request('GET', `/v1/convai/agents/${encodeURIComponent(agentId)}`),
        attachTools: (agentId, toolIds) => request('PATCH', `/v1/convai/agents/${encodeURIComponent(agentId)}`, {
            conversation_config: { agent: { prompt: { tool_ids: toolIds } } }
        })
    };
}

/** Reads the agents (and the tools they already have) the plan needs. */
async function loadAgents(client, agentRefs) {
    const agents = [];

    for (const ref of agentRefs) {
        const agent = await client.getAgent(ref.agentId);

        agents.push({
            ...ref,
            name: agent.name,
            toolIds: agent.conversation_config?.agent?.prompt?.tool_ids || []
        });
    }

    return agents;
}

/**
 * Applies a plan. Creates and updates the tools, then attaches to each agent the
 * ids it lacks (keeping the ones it has).
 */
async function applyPlan(client, plan) {
    const ids = new Map(plan.tools.filter((t) => t.id).map((t) => [t.name, t.id]));
    const log = [];

    for (const tool of plan.tools) {
        if (tool.action === 'create') {
            const created = await client.createTool(tool.config);

            ids.set(tool.name, created.id);
            log.push(`created ${tool.name} (${created.id})`);
        } else if (tool.action === 'update') {
            await client.updateTool(tool.id, tool.config);
            log.push(`updated ${tool.name} (${tool.id})`);
        }
    }

    for (const agent of plan.agents) {
        if (agent.attach.length === 0) {
            continue;
        }

        const merged = [...new Set([...(agent.toolIds || []), ...agent.attach.map((name) => ids.get(name))])];

        await client.attachTools(agent.agentId, merged);
        log.push(`attached ${agent.attach.join(', ')} to the ${agent.key} agent`);
    }

    return log;
}

module.exports = {
    ElevenLabsApiError,
    toElevenLabsToolConfig,
    sameConfig,
    planSync,
    createClient,
    loadAgents,
    applyPlan
};
