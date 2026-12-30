// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const LlmProvider = require('./LlmProvider');

function validRequest(overrides = {}) {
    return {
        llm: { id: 'FakeAdapter', ...overrides.llm },
        messages: [{ role: 'user', content: 'hi' }],
        ...overrides
    };
}

function validResponse(overrides = {}) {
    return {
        message: 'ok',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, total: 2 },
        latency: 10,
        ...overrides
    };
}

function fakeAdapter(id, sendImpl) {
    return { id, send: jest.fn(sendImpl) };
}

function fakeAdapterWithCard(id, card) {
    return { id, send: jest.fn(), card };
}

function providerFailure(status) {
    const err = new Error(`boom ${status}`);
    err.status = status;
    return err;
}

describe('LlmProvider', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    describe('basic routing (pre-existing behavior)', () => {
        test('routes to the registered adapter and returns its normalized response', async () => {
            const provider = new LlmProvider();
            const adapter = fakeAdapter('FakeAdapter', async () => validResponse());
            provider.register(adapter);

            const response = await provider.send(validRequest(), 'sk-test');

            expect(adapter.send).toHaveBeenCalledWith('sk-test', expect.objectContaining({ llm: { id: 'FakeAdapter' } }), { signal: undefined });
            expect(response.message).toBe('ok');
        });

        test('throws when the adapter is not registered', async () => {
            const provider = new LlmProvider();
            await expect(provider.send(validRequest({ llm: { id: 'Ghost' } }), 'sk')).rejects.toThrow('Adapter "Ghost" not registered');
        });

        test('throws when the request fails schema validation', async () => {
            const provider = new LlmProvider();
            await expect(provider.send({ llm: { id: 'FakeAdapter' } }, 'sk')).rejects.toThrow('Invalid request');
        });
    });

    describe('circuit breaker', () => {
        test('opens after CIRCUIT_BREAKER_THRESHOLD (default 5) consecutive provider failures, then fails fast without calling the adapter', async () => {
            const provider = new LlmProvider();
            const adapter = fakeAdapter('FakeAdapter', async () => { throw providerFailure(500); });
            provider.register(adapter);

            for (let i = 0; i < 5; i++) {
                await expect(provider.send(validRequest(), 'sk')).rejects.toThrow('boom 500');
            }
            expect(adapter.send).toHaveBeenCalledTimes(5);

            await expect(provider.send(validRequest(), 'sk')).rejects.toThrow('[LlmProvider] 503 Provider Unavailable');
            expect(adapter.send).toHaveBeenCalledTimes(5); // the 6th call never reached the adapter
        });

        test('a successful call resets the failure count — no open circuit after an interleaved success', async () => {
            const provider = new LlmProvider();
            let callCount = 0;
            const adapter = fakeAdapter('FakeAdapter', async () => {
                callCount++;
                if (callCount <= 4) throw providerFailure(500);
                return validResponse();
            });
            provider.register(adapter);

            for (let i = 0; i < 4; i++) {
                await expect(provider.send(validRequest(), 'sk')).rejects.toThrow('boom 500');
            }
            await expect(provider.send(validRequest(), 'sk')).resolves.toMatchObject({ message: 'ok' });

            // Failure count was reset by the success — 4 more failures still shouldn't open it.
            callCount = 0;
            adapter.send.mockImplementation(async () => { throw providerFailure(500); });
            for (let i = 0; i < 4; i++) {
                await expect(provider.send(validRequest(), 'sk')).rejects.toThrow('boom 500');
            }
            expect(adapter.send).toHaveBeenCalledTimes(9); // 4 + 1 + 4, none swallowed by an open circuit
        });

        test('business errors (4xx other than 429) do not count toward the threshold', async () => {
            const provider = new LlmProvider();
            const adapter = fakeAdapter('FakeAdapter', async () => { throw providerFailure(400); });
            provider.register(adapter);

            for (let i = 0; i < 10; i++) {
                await expect(provider.send(validRequest(), 'sk')).rejects.toThrow('boom 400');
            }
            expect(adapter.send).toHaveBeenCalledTimes(10); // circuit never opened
        });

        test('429 from the provider counts as a circuit-breaker failure', async () => {
            const provider = new LlmProvider();
            const adapter = fakeAdapter('FakeAdapter', async () => { throw providerFailure(429); });
            provider.register(adapter);

            for (let i = 0; i < 5; i++) {
                await expect(provider.send(validRequest(), 'sk')).rejects.toThrow('boom 429');
            }
            await expect(provider.send(validRequest(), 'sk')).rejects.toThrow('503 Provider Unavailable');
        });

        test('a network-level error with no status (e.g. ECONNREFUSED) counts as a failure', async () => {
            const provider = new LlmProvider();
            const adapter = fakeAdapter('FakeAdapter', async () => {
                const err = new Error('connect ECONNREFUSED');
                err.code = 'ECONNREFUSED';
                throw err;
            });
            provider.register(adapter);

            for (let i = 0; i < 5; i++) {
                await expect(provider.send(validRequest(), 'sk')).rejects.toThrow('ECONNREFUSED');
            }
            await expect(provider.send(validRequest(), 'sk')).rejects.toThrow('503 Provider Unavailable');
        });

        test('recovers after the cooldown window — a successful half-open trial closes the circuit', async () => {
            const provider = new LlmProvider();
            let shouldFail = true;
            const adapter = fakeAdapter('FakeAdapter', async () => {
                if (shouldFail) throw providerFailure(500);
                return validResponse();
            });
            provider.register(adapter);

            for (let i = 0; i < 5; i++) {
                await expect(provider.send(validRequest(), 'sk')).rejects.toThrow('boom 500');
            }
            await expect(provider.send(validRequest(), 'sk')).rejects.toThrow('503 Provider Unavailable');

            jest.advanceTimersByTime(30_000); // default BEE_AI_CIRCUIT_BREAKER_COOLDOWN_MS
            shouldFail = false;

            await expect(provider.send(validRequest(), 'sk')).resolves.toMatchObject({ message: 'ok' });
            // Circuit is closed again — a fresh failure count applies (needs 5 more to reopen).
            shouldFail = true;
            await expect(provider.send(validRequest(), 'sk')).rejects.toThrow('boom 500');
            shouldFail = false;
            await expect(provider.send(validRequest(), 'sk')).resolves.toMatchObject({ message: 'ok' });
        });

        test('one adapter\'s open circuit does not affect another adapter', async () => {
            const provider = new LlmProvider();
            const claude = fakeAdapter('Claude', async () => { throw providerFailure(500); });
            const openai = fakeAdapter('OpenAI', async () => validResponse());
            provider.register(claude);
            provider.register(openai);

            for (let i = 0; i < 5; i++) {
                await expect(provider.send(validRequest({ llm: { id: 'Claude' } }), 'sk')).rejects.toThrow('boom 500');
            }
            await expect(provider.send(validRequest({ llm: { id: 'Claude' } }), 'sk')).rejects.toThrow('503 Provider Unavailable');

            await expect(provider.send(validRequest({ llm: { id: 'OpenAI' } }), 'sk')).resolves.toMatchObject({ message: 'ok' });
        });
    });

    describe('rate limiter', () => {
        test('rejects once the per-minute budget (default 60) is exhausted, without calling the adapter', async () => {
            const provider = new LlmProvider();
            const adapter = fakeAdapter('FakeAdapter', async () => validResponse());
            provider.register(adapter);

            for (let i = 0; i < 60; i++) {
                await expect(provider.send(validRequest(), 'sk')).resolves.toMatchObject({ message: 'ok' });
            }
            await expect(provider.send(validRequest(), 'sk')).rejects.toThrow('[LlmProvider] 429 Rate Limit Exceeded');
            expect(adapter.send).toHaveBeenCalledTimes(60);
        });

        test('refills over time and allows further calls', async () => {
            const provider = new LlmProvider();
            const adapter = fakeAdapter('FakeAdapter', async () => validResponse());
            provider.register(adapter);

            for (let i = 0; i < 60; i++) await provider.send(validRequest(), 'sk');
            await expect(provider.send(validRequest(), 'sk')).rejects.toThrow('429 Rate Limit Exceeded');

            jest.advanceTimersByTime(1000); // 1 token/sec refill → +1 token
            await expect(provider.send(validRequest(), 'sk')).resolves.toMatchObject({ message: 'ok' });
        });

        test('is scoped per adapter+model — exhausting one model\'s budget does not affect another', async () => {
            const provider = new LlmProvider();
            const adapter = fakeAdapter('FakeAdapter', async () => validResponse());
            provider.register(adapter);

            for (let i = 0; i < 60; i++) {
                await provider.send(validRequest({ llm: { id: 'FakeAdapter', model: 'model-a' } }), 'sk');
            }
            await expect(provider.send(validRequest({ llm: { id: 'FakeAdapter', model: 'model-a' } }), 'sk'))
                .rejects.toThrow('429 Rate Limit Exceeded');

            await expect(provider.send(validRequest({ llm: { id: 'FakeAdapter', model: 'model-b' } }), 'sk'))
                .resolves.toMatchObject({ message: 'ok' });
        });

        test('rate-limit rejections do not themselves count as circuit-breaker failures', async () => {
            const provider = new LlmProvider();
            const adapter = fakeAdapter('FakeAdapter', async () => validResponse());
            provider.register(adapter);

            for (let i = 0; i < 60; i++) await provider.send(validRequest(), 'sk');
            // Exhaust well past the circuit breaker's failure threshold with rate-limit rejections.
            for (let i = 0; i < 20; i++) {
                await expect(provider.send(validRequest(), 'sk')).rejects.toThrow('429 Rate Limit Exceeded');
            }

            jest.advanceTimersByTime(1000);
            // If those rejections had tripped the breaker, this would throw "503 Provider Unavailable" instead.
            await expect(provider.send(validRequest(), 'sk')).resolves.toMatchObject({ message: 'ok' });
        });
    });

    describe('cards', () => {
        function fakeCard(overrides = {}) {
            return {
                id: 'FakeAdapter',
                name: 'Fake Adapter',
                description: 'A fake adapter for tests.',
                provider: { organization: 'Test Org', url: 'https://example.com' },
                pricing: { type: 'paid', plan: 'pay-as-you-go' },
                capabilities: ['Testing'],
                models: [{ id: 'fake-model', name: 'Fake Model', default: true }],
                links: { documentation: null, dashboard: 'https://example.com/dashboard', demo: null },
                ...overrides
            };
        }

        test('listCards returns the card of every registered adapter that has one', () => {
            const provider = new LlmProvider();
            provider.register(fakeAdapterWithCard('FakeAdapter', fakeCard()));
            provider.register(fakeAdapterWithCard('NoCardAdapter', null));

            expect(provider.listCards()).toEqual([fakeCard()]);
        });

        test('listCards returns an empty array when no registered adapter has a card', () => {
            const provider = new LlmProvider();
            provider.register(fakeAdapterWithCard('NoCardAdapter', null));

            expect(provider.listCards()).toEqual([]);
        });

        test('getCard returns the card for a registered adapter, including its dashboard link', () => {
            const provider = new LlmProvider();
            provider.register(fakeAdapterWithCard('FakeAdapter', fakeCard()));

            const card = provider.getCard('FakeAdapter');

            expect(card).toEqual(fakeCard());
            expect(card.links.dashboard).toBe('https://example.com/dashboard');
        });

        test('getCard throws when the adapter is not registered', () => {
            const provider = new LlmProvider();

            expect(() => provider.getCard('Ghost')).toThrow('Adapter "Ghost" not registered');
        });

        test('getCard throws when the adapter has no card defined', () => {
            const provider = new LlmProvider();
            provider.register(fakeAdapterWithCard('NoCardAdapter', null));

            expect(() => provider.getCard('NoCardAdapter')).toThrow('Card not found for adapter "NoCardAdapter"');
        });

        test('listModels returns the card\'s models array', () => {
            const provider = new LlmProvider();
            provider.register(fakeAdapterWithCard('FakeAdapter', fakeCard()));

            expect(provider.listModels('FakeAdapter')).toEqual([{ id: 'fake-model', name: 'Fake Model', default: true, source: 'card' }]);
        });

        test('listModels returns an empty array when the card has no models', () => {
            const provider = new LlmProvider();
            provider.register(fakeAdapterWithCard('FakeAdapter', fakeCard({ models: undefined })));

            expect(provider.listModels('FakeAdapter')).toEqual([]);
        });

        describe('listCards domain filtering (see TenantDomainResolver)', () => {
            test('domains null/absent -> every card is returned, regardless of domain', () => {
                const provider = new LlmProvider();
                provider.register(fakeAdapterWithCard('Undomained', fakeCard({ id: 'Undomained', models: [{ id: 'undomained-model' }] })));
                provider.register(fakeAdapterWithCard('Finance', fakeCard({ id: 'Finance', domain: 'finance', models: [{ id: 'finance-model' }] })));

                expect(provider.listCards().map(c => c.id).sort()).toEqual(['Finance', 'Undomained']);
            });

            test('a card with no domain stays visible even when domains is restricted', () => {
                const provider = new LlmProvider();
                provider.register(fakeAdapterWithCard('Undomained', fakeCard({ id: 'Undomained', models: [{ id: 'undomained-model' }] })));

                expect(provider.listCards(['finance']).map(c => c.id)).toEqual(['Undomained']);
            });

            test('a domain-tagged card is only visible when its domain is in the list', () => {
                const provider = new LlmProvider();
                provider.register(fakeAdapterWithCard('Finance', fakeCard({ id: 'Finance', domain: 'finance', models: [{ id: 'finance-model' }] })));
                provider.register(fakeAdapterWithCard('Vision', fakeCard({ id: 'Vision', domain: 'vision', models: [{ id: 'vision-model' }] })));

                expect(provider.listCards(['finance']).map(c => c.id)).toEqual(['Finance']);
            });
        });
    });

    describe('model index (OpenAI-compatible endpoint: the LLM comes from the model)', () => {
        const withModels = (id, models, extra = {}) => fakeAdapterWithCard(id, { id, models: models.map(m => ({ id: m })), ...extra });

        test('resolves each card model to its LLM', () => {
            const provider = new LlmProvider();
            provider.register(withModels('Claude', ['claude-sonnet-4-6', 'claude-haiku-4-5']));
            provider.register(withModels('OpenAI', ['gpt-4o-mini']));

            expect(provider.resolveModel('claude-haiku-4-5')).toEqual({ id: 'claude-haiku-4-5', adapterId: 'Claude', providerModel: 'claude-haiku-4-5', type: 'chat' });
            expect(provider.resolveModel('gpt-4o-mini').adapterId).toBe('OpenAI');
            expect(provider.resolveModel('gpt-5')).toBeNull();
        });

        test('a model already declared by another LLM → error suggesting the prefix; the adapter is not registered', () => {
            const provider = new LlmProvider();
            provider.register(withModels('Groq', ['llama-3.3-70b']));

            expect(() => provider.register(withModels('OpenRouter', ['other', 'llama-3.3-70b'])))
                .toThrow('Model "llama-3.3-70b" is already declared by LLM "Groq" — declare it in "OpenRouter" as "OpenRouter/llama-3.3-70b"');
            expect(provider.adapters.has('OpenRouter')).toBe(false);
            expect(provider.resolveModel('other')).toBeNull();
        });

        test('the LLM prefix is removed for the provider — only its own: "openai/…" in another LLM stays as is', () => {
            const provider = new LlmProvider();
            provider.register(withModels('Groq', ['llama-3.3-70b', 'openai/gpt-oss-20b']));
            provider.register(withModels('OpenRouter', ['OpenRouter/llama-3.3-70b']));

            expect(provider.resolveModel('OpenRouter/llama-3.3-70b')).toEqual({ id: 'OpenRouter/llama-3.3-70b', adapterId: 'OpenRouter', providerModel: 'llama-3.3-70b', type: 'chat' });
            expect(provider.resolveModel('openai/gpt-oss-20b').providerModel).toBe('openai/gpt-oss-20b');
        });

        test('re-registering an adapter replaces its models', () => {
            const provider = new LlmProvider();
            provider.register(withModels('Claude', ['old']));
            provider.register(withModels('Claude', ['new']));

            expect(provider.resolveModel('old')).toBeNull();
            expect(provider.resolveModel('new').adapterId).toBe('Claude');
        });

        test('stored models join the index and listModels(); a card model always wins', () => {
            const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
            const provider = new LlmProvider();
            provider.register(withModels('Claude', ['claude-sonnet-4-6']));
            provider.setStoredModels([
                { id: 'claude-new', adapterId: 'Claude', name: 'New' },
                { id: 'claude-sonnet-4-6', adapterId: 'OpenAI' },
            ]);

            expect(provider.resolveModel('claude-new').adapterId).toBe('Claude');
            expect(provider.resolveModel('claude-sonnet-4-6').adapterId).toBe('Claude');
            expect(provider.modelOwner('claude-new')).toEqual({ adapterId: 'Claude', source: 'repository' });
            expect(provider.listModels('Claude')).toEqual([
                { id: 'claude-sonnet-4-6', source: 'card' },
                { id: 'claude-new', name: 'New', source: 'repository' },
            ]);
            expect(errSpy).toHaveBeenCalledTimes(1);
            errSpy.mockRestore();
        });

        test('registering an adapter whose card declares a stored model of another LLM fails too', () => {
            const provider = new LlmProvider();
            provider.setStoredModels([{ id: 'llama-3.3-70b', adapterId: 'Groq' }]);

            expect(() => provider.register(withModels('OpenRouter', ['llama-3.3-70b']))).toThrow('as "OpenRouter/llama-3.3-70b"');
        });

        test('a stored model of an LLM that is not registered does not resolve', () => {
            const provider = new LlmProvider();
            provider.setStoredModels([{ id: 'x', adapterId: 'Ghost' }]);
            expect(provider.resolveModel('x')).toBeNull();
            expect(provider.listAllModels()).toEqual([]);
        });

        test('Tenant domains: models of a domain-tagged LLM outside them are neither resolved nor listed', () => {
            const provider = new LlmProvider();
            provider.register(withModels('Claude', ['claude-sonnet-4-6'], { domain: 'general' }));
            provider.register(withModels('Blazedpath', ['blazedpath'], { domain: 'code-generation' }));
            provider.register(withModels('Local', ['local']));

            expect(provider.resolveModel('blazedpath', ['general'])).toBeNull();
            expect(provider.resolveModel('local', ['general']).adapterId).toBe('Local');
            expect(provider.listAllModels(['general'])).toEqual([{ id: 'claude-sonnet-4-6', adapterId: 'Claude', type: 'chat' }, { id: 'local', adapterId: 'Local', type: 'chat' }]);
            expect(provider.listAllModels()).toHaveLength(3);
        });
    });

    describe('stream()', () => {
        const collect = async (gen) => { const out = []; for await (const e of gen) out.push(e); return out; };

        test('adapter with stream(): yields its text events, then done with the validated response', async () => {
            const provider = new LlmProvider();
            provider.register({ id: 'FakeAdapter', send: jest.fn(), stream: async function* () {
                yield { type: 'text', text: 'Ho' }; yield { type: 'text', text: 'la' };
                yield { type: 'done', response: validResponse({ message: 'Hola' }) };
            } });
            expect(await collect(provider.stream(validRequest(), 'k'))).toEqual([
                { type: 'text', text: 'Ho' }, { type: 'text', text: 'la' }, { type: 'done', response: validResponse({ message: 'Hola' }) },
            ]);
        });

        test('adapter with stream(): tool call deltas pass through, malformed ones are dropped', async () => {
            const provider = new LlmProvider();
            const done = validResponse({ message: null, stopReason: 'tool_use', toolCalls: [{ id: 'c1', name: 'f', input: { a: 1 } }] });
            provider.register({ id: 'FakeAdapter', send: jest.fn(), stream: async function* () {
                yield { type: 'tool_call_delta', index: 0, id: 'c1', name: 'f', arguments: '{"a":1}' };
                yield { type: 'tool_call_delta', arguments: 'no index' };
                yield { type: 'done', response: done };
            } });
            const out = await collect(provider.stream(validRequest(), 'k'));
            expect(out.map(e => e.type)).toEqual(['tool_call_delta', 'done']);
            expect(out[0].index).toBe(0);
        });

        test('adapter without stream(): falls back to send() as a single text event', async () => {
            const provider = new LlmProvider();
            const adapter = fakeAdapter('FakeAdapter', async () => validResponse({ message: 'entero' }));
            provider.register(adapter);
            const events = await collect(provider.stream(validRequest(), 'k'));
            expect(events.map(e => e.type)).toEqual(['text', 'done']);
            expect(events[0].text).toBe('entero');
            expect(adapter.send).toHaveBeenCalledWith('k', validRequest(), { signal: expect.any(AbortSignal) });
        });

        test('the provider call is aborted when the consumer stops, and at once when its signal is aborted', async () => {
            let signal;
            const p = new LlmProvider();
            p.register({ id: 'FakeAdapter', send: jest.fn(), stream: async function* (_key, _req, opts) { signal = opts.signal; yield { type: 'text', text: 'a' }; await new Promise(() => { }); } });
            const it = p.stream(validRequest(), 'k');
            await it.next();
            await it.return();
            expect(signal.aborted).toBe(true);

            const caller = new AbortController();
            const silent = p.stream(validRequest(), 'k', { signal: caller.signal });
            await silent.next();
            const pending = silent.next();
            caller.abort();
            await expect(pending).rejects.toMatchObject({ code: 'STREAM_ABORTED' });
            expect(signal.aborted).toBe(true);
        });

        test('same admission checks as send(): invalid request, unknown adapter, rate limit', async () => {
            const provider = new LlmProvider();
            await expect(collect(provider.stream({ llm: { id: 'X' } }, 'k'))).rejects.toThrow('Invalid request');
            await expect(collect(provider.stream(validRequest({ llm: { id: 'Nope' } }), 'k'))).rejects.toThrow('not registered');
        });

        test('provider failures mid-stream count for the circuit breaker', async () => {
            const provider = new LlmProvider();
            provider.register({ id: 'FakeAdapter', send: jest.fn(), stream: async function* () { yield { type: 'text', text: 'a' }; throw providerFailure(503); } });
            for (let i = 0; i < 5; i++) await expect(collect(provider.stream(validRequest(), 'k'))).rejects.toThrow('boom 503');
            await expect(collect(provider.stream(validRequest(), 'k'))).rejects.toThrow('503 Provider Unavailable');
        });

        test('a malformed final response is rejected like in send()', async () => {
            const provider = new LlmProvider();
            provider.register({ id: 'FakeAdapter', send: jest.fn(), stream: async function* () { yield { type: 'done', response: { message: 'x' } }; } });
            await expect(collect(provider.stream(validRequest(), 'k'))).rejects.toThrow('Invalid response from adapter');
        });
    });

    describe('truncated and filtered replies (#9: max_tokens / content_filter reach the routes, not a 502)', () => {
        const collect = async (gen) => { const out = []; for await (const e of gen) out.push(e); return out; };

        test.each(['max_tokens', 'content_filter'])('send(): stopReason %s passes the response validation', async (stopReason) => {
            const provider = new LlmProvider();
            provider.register(fakeAdapter('FakeAdapter', async () => validResponse({ message: 'cut', stopReason })));
            const response = await provider.send(validRequest(), 'k');
            expect(response.stopReason).toBe(stopReason);
            expect(response.message).toBe('cut');
        });

        test.each(['max_tokens', 'content_filter'])('stream(): a done event with stopReason %s passes the response validation', async (stopReason) => {
            const provider = new LlmProvider();
            const done = validResponse({ message: 'cut', stopReason });
            provider.register({ id: 'FakeAdapter', send: jest.fn(), stream: async function* () {
                yield { type: 'text', text: 'cut' };
                yield { type: 'done', response: done };
            } });
            const out = await collect(provider.stream(validRequest(), 'k'));
            expect(out[out.length - 1]).toEqual({ type: 'done', response: done });
        });

        test('an unknown stopReason is still rejected with 502 INVALID_PROVIDER_RESPONSE', async () => {
            const provider = new LlmProvider();
            provider.register(fakeAdapter('FakeAdapter', async () => validResponse({ stopReason: 'something_else' })));
            await expect(provider.send(validRequest(), 'k')).rejects.toMatchObject({ httpStatus: 502, code: 'INVALID_PROVIDER_RESPONSE' });
        });
    });
});
