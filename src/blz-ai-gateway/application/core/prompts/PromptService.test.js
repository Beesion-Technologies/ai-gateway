// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const PromptService = require('./PromptService');
const { MemoryPromptRepository } = require('../../../infraestructure/output/repository/prompts/PromptRepositories');

const admin = { origin: { username: 'pm', roles: ['prompt-admin'] } };
const template = {
    description: 'Soporte',
    messages: [{ role: 'system', content: 'Sos el asistente de {{company}}. Respondé en {{lang}}.' }, { role: 'user', content: 'Cliente: {{customer.name}}' }],
    variables: { type: 'object', required: ['company', 'lang', 'customer'], properties: { company: { type: 'string' }, lang: { enum: ['es', 'en'] }, customer: { type: 'object' } } },
    defaults: { temperature: 0.2, maxTokens: 300, model: 'claude-haiku-4-5' },
};

function service(roles = ['prompt-admin']) { return new PromptService({ repository: new MemoryPromptRepository(), adminRoles: roles }); }

describe('PromptService', () => {
    test('versions: 1.0.0 then next patch; immutable; labels point to a version; admin roles', async () => {
        const s = service();
        expect((await s.createVersion('support', template, admin)).version).toBe('1.0.0');
        expect((await s.createVersion('support', { ...template, notes: 'tono' }, admin)).version).toBe('1.0.1');
        await expect(s.createVersion('support', { ...template, version: '1.0.0' }, admin)).rejects.toMatchObject({ httpStatus: 400 });
        await expect(s.createVersion('support', template, { origin: { roles: ['dev'] } })).rejects.toMatchObject({ httpStatus: 403, code: 'PROMPT_FORBIDDEN' });
        await s.setLabel('support', 'production', '1.0.0', admin);
        await expect(s.setLabel('support', 'production', '9.9.9', admin)).rejects.toMatchObject({ httpStatus: 404 });
        expect(await s.list()).toEqual([expect.objectContaining({ name: 'support', labels: { production: '1.0.0' }, latestVersion: '1.0.1', versions: 2 })]);
    });

    test.each([
        ['{{#if x}}y{{/if}}'], ['{{> partial}}'], ['{{lookup a b}}'], ['{{log}}'], ['{{../up}}'], ['{{@root.x}}'], ['{{x'],
    ])('templates without logic only: rejects %s', async (content) => {
        await expect(service().createVersion('p', { messages: [{ role: 'user', content }] }, admin)).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_PROMPT' });
    });

    test('render: label or version, variables validated, no HTML escaping, missing variable → 400', async () => {
        const s = service();
        await s.createVersion('support', template, admin);
        await s.setLabel('support', 'production', '1.0.0', admin);
        const r = await s.render({ name: 'support', variables: { company: 'ACME & Co', lang: 'es', customer: { name: 'Ana <ana@x.com>' } } });
        expect(r).toMatchObject({ name: 'support', version: '1.0.0', messages: [
            { role: 'system', content: 'Sos el asistente de ACME & Co. Respondé en es.' },
            { role: 'user', content: 'Cliente: Ana <ana@x.com>' },
        ] });
        await expect(s.render({ name: 'support', variables: { company: 'x', lang: 'fr', customer: {} } })).rejects.toMatchObject({ httpStatus: 400 });
        await expect(s.render({ name: 'support', label: 'staging', variables: {} })).rejects.toMatchObject({ httpStatus: 404 });
        await s.createVersion('loose', { messages: [{ role: 'user', content: 'Hola {{name}}' }] }, admin);
        await expect(s.render({ name: 'loose', version: '1.0.0', variables: {} })).rejects.toMatchObject({ httpStatus: 400 });
    });

    test('apply: rendered messages first, defaults only where the caller set nothing, promptRef for the usage record', async () => {
        const s = service();
        await s.createVersion('support', template, admin);
        await s.setLabel('support', 'production', '1.0.0', admin);
        const out = await s.apply({
            llm: { id: 'Claude', temperature: 0.9 },
            messages: [{ role: 'user', content: '¿Horario?' }],
            prompt: { name: 'support', variables: { company: 'ACME', lang: 'es', customer: { name: 'Ana' } } },
        });
        expect(out.llm).toEqual({ id: 'Claude', temperature: 0.9, maxTokens: 300, model: 'claude-haiku-4-5' });
        expect(out.messages.map(m => m.role)).toEqual(['system', 'user', 'user']);
        expect(out.messages[2].content).toBe('¿Horario?');
        expect(out.promptRef).toEqual({ name: 'support', version: '1.0.0' });
        expect(out.prompt).toBeUndefined();
    });
});
