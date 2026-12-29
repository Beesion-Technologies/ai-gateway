// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const mockCreate = jest.fn();

jest.mock('openai', () => {
    return jest.fn().mockImplementation(() => ({
        chat: { completions: { create: mockCreate } }
    }));
});

const MoondreamAdapter = require('./MoondreamAdapter');

// MoondreamAdapter adds no logic of its own beyond id/model/serviceUrl —
// the request/response handling is entirely SelfHostedAdapter's (already
// exercised via BlazedpathAdapter's contract). This only covers what this
// subclass actually overrides.
describe('MoondreamAdapter', () => {
    let adapter;

    beforeEach(() => {
        adapter = new MoondreamAdapter('http://moondream.local:8080');
        mockCreate.mockReset();
    });

    function visionMessages() {
        return [
            { role: 'user', content: [
                { type: 'text', text: 'Describe esta imagen detalladamente.' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }
            ] }
        ];
    }

    test('forwards text + image_url content blocks unchanged and normalizes the OpenAI-shaped response', async () => {
        mockCreate.mockResolvedValue({
            choices: [{ message: { content: 'La imagen muestra un diagrama UML...' } }],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
        });

        const response = await adapter.send('', { llm: { id: 'Moondream', maxTokens: 512 }, messages: visionMessages() });

        expect(mockCreate).toHaveBeenCalledTimes(1);
        const [params] = mockCreate.mock.calls[0];
        expect(params.model).toBe('moondream2');
        expect(params.messages).toEqual(visionMessages());
        expect(response.message).toBe('La imagen muestra un diagrama UML...');
        expect(response.stopReason).toBe('end_turn');
        expect(response.usage).toEqual(expect.objectContaining({ inputTokens: 20, outputTokens: 10, total: 30 }));
    });

    test('id is "Moondream" and default model is "moondream2"', () => {
        expect(adapter.id).toBe('Moondream');
        expect(adapter.model).toBe('moondream2');
    });

    test('resolves the base URL from BLZ_AI_LLM_MOONDREAM_SERVICE_URL when no constructor arg is given', () => {
        process.env.BLZ_AI_LLM_MOONDREAM_SERVICE_URL = 'http://from-env:9000';
        try {
            expect(new MoondreamAdapter()._serviceUrl).toBe('http://from-env:9000');
        } finally {
            delete process.env.BLZ_AI_LLM_MOONDREAM_SERVICE_URL;
        }
    });

    test('falls back to the hardcoded default (port 8080) when neither constructor arg nor env var is set', () => {
        delete process.env.BLZ_AI_LLM_MOONDREAM_SERVICE_URL;
        expect(new MoondreamAdapter()._serviceUrl).toBe('http://moondream2-service:8080');
    });
});
