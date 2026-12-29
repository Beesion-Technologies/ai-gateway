// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const MessageTextWalker = require('./MessageTextWalker');
const LanguageResolver = require('./LanguageResolver');

const inspect = { roles: ['user', 'assistant', 'tool'], toolCallArguments: true };

describe('MessageTextWalker', () => {
    const request = () => ({
        llm: { id: 'Claude' },
        messages: [
            { role: 'system', content: 'Soporte de acme@acme.com' },
            { role: 'user', content: 'Hola, soy Juan' },
            { role: 'user', content: [{ type: 'text', text: 'mirá esto' }, { type: 'image', source: {} }] },
            { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'send', arguments: '{"to":"a@x.com","opts":{"cc":["b@x.com"]},"n":1}' } }] },
            { role: 'tool', tool_call_id: 'c1', content: 'enviado a a@x.com' },
        ],
    });

    test('collects inspectable texts, skips system and counts unsupported blocks', () => {
        const { slots, unsupported } = MessageTextWalker.fromRequest(request(), inspect);
        expect(slots.map(s => s.text)).toEqual(['Hola, soy Juan', 'mirá esto', 'a@x.com', 'b@x.com', 'enviado a a@x.com']);
        expect(unsupported).toBe(1);
    });

    test('rewrites a deep clone and keeps tool_call arguments valid JSON — never mutates the original', () => {
        const original = request();
        const { clone, slots } = MessageTextWalker.fromRequest(original, inspect);
        slots.forEach(s => s.set(s.text.toUpperCase()));

        expect(original.messages[1].content).toBe('Hola, soy Juan');
        expect(clone.messages[1].content).toBe('HOLA, SOY JUAN');
        expect(JSON.parse(clone.messages[3].tool_calls[0].function.arguments)).toEqual({ to: 'A@X.COM', opts: { cc: ['B@X.COM'] }, n: 1 });
        expect(clone.messages[0].content).toBe('Soporte de acme@acme.com');
    });

    test('treats non-JSON tool arguments as plain text', () => {
        const req = { messages: [{ role: 'assistant', tool_calls: [{ id: 'c', type: 'function', function: { name: 'x', arguments: 'not json' } }] }] };
        const { slots } = MessageTextWalker.fromRequest(req, inspect);
        expect(slots.map(s => s.text)).toEqual(['not json']);
    });

    test('fromResponse covers message and nested toolCalls[].input strings', () => {
        const response = { message: 'ok', toolCalls: [{ id: 'c', name: 'send', input: { to: 'x', list: ['y', 2] } }] };
        const { clone, slots } = MessageTextWalker.fromResponse(response);
        expect(slots.map(s => s.text)).toEqual(['ok', 'x', 'y']);
        slots[1].set('Z');
        expect(clone.toolCalls[0].input.to).toBe('Z');
        expect(response.toolCalls[0].input.to).toBe('x');
    });
});

describe('LanguageResolver', () => {
    const languages = { supported: ['es', 'pt', 'en'], default: 'es', strategy: 'all' };

    test('all → every supported language', () => {
        expect(LanguageResolver.forText('Oi João', languages)).toEqual(['es', 'pt', 'en']);
    });

    test('detect → detected language, default when inconclusive', () => {
        const detect = { ...languages, strategy: 'detect' };
        expect(LanguageResolver.forText('Por favor, ligue para João da Silva, obrigado', detect)).toEqual(['pt']);
        expect(LanguageResolver.forText('Please call John Smith and thank you', detect)).toEqual(['en']);
        expect(LanguageResolver.forText('Llamá a María José Fernández, gracias', detect)).toEqual(['es']);
        expect(LanguageResolver.forText('12345', detect)).toEqual(['es']);
    });

    test('detect ignores e-mails and URLs (".com" would vote for pt)', () => {
        const detect = { ...languages, strategy: 'detect' };
        expect(LanguageResolver.forText('Copiá a ana@acme.com y a juan@acme.com; respondé siempre a ana@acme.com', detect)).toEqual(['es']);
        expect(LanguageResolver.forText('Mirá la doc en https://docs.acme.com/da/do y avisame', detect)).toEqual(['es']);
        expect(LanguageResolver.detect('ana@acme.com.br', ['es', 'pt', 'en'])).toBeNull();
    });
});
