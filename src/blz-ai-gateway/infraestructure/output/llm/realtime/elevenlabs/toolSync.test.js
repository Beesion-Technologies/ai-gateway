// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const {
    toElevenLabsToolConfig,
    sameConfig,
    planSync,
    createClient,
    loadAgents,
    applyPlan
} = require('./toolSync.js');

const CREATE_ARRANGEMENT = {
    name: 'create_arrangement',
    description: 'Registers the payment agreement.',
    parameters: {
        type: 'object',
        properties: {
            arrangementPaymentOptionId: { type: 'string', description: 'Option the customer accepted.' },
            firstInstallmentDueDate: { type: 'string', description: 'YYYY-MM-DD' },
            installments: { type: 'integer', enum: [1, 3, 6] },
            note: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }
        },
        required: ['arrangementPaymentOptionId', 'firstInstallmentDueDate']
    }
};

describe('ElevenLabs tool sync', () => {
    test('a flow tool becomes a client tool that waits for the result', () => {
        const config = toElevenLabsToolConfig(CREATE_ARRANGEMENT);

        expect(config).toEqual(expect.objectContaining({
            type: 'client',
            name: 'create_arrangement',
            description: 'Registers the payment agreement.',
            expects_response: true,
            response_timeout_secs: 20,
            pre_tool_speech: 'force'
        }));
        expect(config.parameters.required).toEqual(['arrangementPaymentOptionId', 'firstInstallmentDueDate']);
        expect(config.parameters.properties.arrangementPaymentOptionId).toEqual({ type: 'string', description: 'Option the customer accepted.' });
        expect(config.parameters.properties.installments.enum).toEqual(['1', '3', '6']);
        expect(config.parameters.properties.note).toEqual(expect.objectContaining({ type: 'object', required: ['text'] }));
    });

    test('the agent is forced to say something before a tool (so the customer does not hear silence), unless the flow says otherwise', () => {
        expect(toElevenLabsToolConfig({ name: 'a', description: 'x' }).pre_tool_speech).toBe('force');
        expect(toElevenLabsToolConfig({ name: 'a', description: 'x', elevenlabs: { preToolSpeech: 'auto' } }).pre_tool_speech).toBe('auto');
    });

    test('a tool already registered with the default (auto) is updated to the forced pre-tool speech', () => {
        const config = toElevenLabsToolConfig(CREATE_ARRANGEMENT);
        const registered = { id: 'tool_a', tool_config: { ...config, pre_tool_speech: 'auto' } };

        expect(sameConfig(registered.tool_config, config)).toBe(false);
        // a config the API returns without the field is "auto"
        const { pre_tool_speech: _omitted, ...withoutField } = config;

        expect(sameConfig(withoutField, config)).toBe(false);
        expect(planSync({ definitions: [CREATE_ARRANGEMENT], existingTools: [registered], agents: [] }).tools[0].action).toBe('update');
    });

    test('a tool without parameters is valid', () => {
        const config = toElevenLabsToolConfig({ name: 'ping', description: 'x' });

        expect(config.parameters).toEqual({ type: 'object', description: '', required: [], properties: {} });
    });

    test('plan: creates what does not exist, leaves what is equal, updates what differs, attaches what the agent lacks', () => {
        const config = toElevenLabsToolConfig(CREATE_ARRANGEMENT);
        const send = { name: 'send_payment_info', description: 'Sends it.' };
        const existing = [
            // extra fields the API adds by itself do not count as a difference
            { id: 'tool_a', tool_config: { ...config, force_pre_tool_speech: false, tool_call_sound: null } },
            { id: 'tool_b', tool_config: { ...toElevenLabsToolConfig(send), description: 'old text' } }
        ];

        const plan = planSync({
            definitions: [CREATE_ARRANGEMENT, send, { name: 'brand_new', description: 'n' }],
            existingTools: existing,
            agents: [{ key: 'asterisk', agentId: 'agent_1', toolIds: ['tool_end', 'tool_a'] }]
        });

        expect(plan.tools.map((t) => [t.name, t.action])).toEqual([
            ['create_arrangement', 'unchanged'],
            ['send_payment_info', 'update'],
            ['brand_new', 'create']
        ]);
        expect(plan.agents[0].attach).toEqual(['send_payment_info', 'brand_new']);
    });

    test('sameConfig ignores order of required and API defaults, notices a changed description', () => {
        const a = toElevenLabsToolConfig(CREATE_ARRANGEMENT);
        const b = { ...a, parameters: { ...a.parameters, required: [...a.parameters.required].reverse() } };

        expect(sameConfig(a, b)).toBe(true);
        expect(sameConfig(a, { ...a, description: 'other' })).toBe(false);
    });

    describe('applying a plan', () => {
        function fakeApi() {
            const calls = [];
            const fetchImpl = async (url, options) => {
                const path = new URL(url).pathname;
                const body = options.body ? JSON.parse(options.body) : undefined;

                calls.push({ method: options.method, path, body, key: options.headers['xi-api-key'] });

                if (options.method === 'POST' && path === '/v1/convai/tools') {
                    return { ok: true, status: 200, text: async () => JSON.stringify({ id: `tool_${body.tool_config.name}` }) };
                }

                if (options.method === 'GET' && path.startsWith('/v1/convai/agents/')) {
                    return {
                        ok: true,
                        status: 200,
                        text: async () => JSON.stringify({ name: 'Agent', conversation_config: { agent: { prompt: { tool_ids: ['tool_end'] } } } })
                    };
                }

                return { ok: true, status: 200, text: async () => '{}' };
            };

            return { calls, client: createClient({ apiKey: 'k', apiUrl: 'https://el.test/', fetchImpl }) };
        }

        test('creates, updates, and attaches keeping the tools the agent already has', async () => {
            const { calls, client } = fakeApi();
            const agents = await loadAgents(client, [{ key: 'asterisk', agentId: 'agent_1' }]);
            const plan = planSync({
                definitions: [CREATE_ARRANGEMENT, { name: 'send_payment_info', description: 'Sends it.' }],
                existingTools: [{ id: 'tool_old', tool_config: { ...toElevenLabsToolConfig({ name: 'send_payment_info', description: 'old' }) } }],
                agents
            });

            const log = await applyPlan(client, plan);
            const attach = calls.find((c) => c.method === 'PATCH' && c.path === '/v1/convai/agents/agent_1');

            expect(log).toEqual([
                'created create_arrangement (tool_create_arrangement)',
                'updated send_payment_info (tool_old)',
                'attached create_arrangement, send_payment_info to the asterisk agent'
            ]);
            expect(attach.body.conversation_config.agent.prompt.tool_ids).toEqual(['tool_end', 'tool_create_arrangement', 'tool_old']);
            expect(calls.every((c) => c.key === 'k')).toBe(true);
            // nothing is ever deleted
            expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
        });

        test('an API error says what failed, without the key', async () => {
            const client = createClient({
                apiKey: 'secret-key',
                fetchImpl: async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ detail: { status: 'missing_permissions', message: 'no write access' } }) })
            });

            await expect(client.createTool({ name: 'x' })).rejects.toThrow(/answered 401: no write access/);
            await expect(client.createTool({ name: 'x' })).rejects.not.toThrow(/secret-key/);
        });
    });
});
