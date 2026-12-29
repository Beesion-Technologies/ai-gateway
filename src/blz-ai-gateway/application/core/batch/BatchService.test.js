// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const BatchService = require('./BatchService');
const { MemoryBatchRepository } = require('../../../infraestructure/output/repository/batch/BatchRepositories');

const md = (username, roles = []) => ({ origin: { username, roles } });
const jsonl = (rows) => rows.map(r => JSON.stringify(r)).join('\n');
const line = (id, content = 'hola', url = '/v1/chat/completions') => ({ custom_id: id, method: 'POST', url, body: { model: 'm', messages: [{ role: 'user', content }] } });

function setup({ executor, ...opts } = {}) {
    let now = 1_000_000;
    const clock = { now: () => now, advance: (ms) => { now += ms; } };
    const calls = [];
    const exec = executor ?? (async (endpoint, body, metadata) => {
        calls.push({ endpoint, body, metadata });
        return { statusCode: 200, body: { echo: body.messages[0].content }, headers: {} };
    });
    const service = new BatchService({ repository: new MemoryBatchRepository(), executor: exec, now: clock.now, retryBaseMs: 10, adminRoles: ['ops'], ...opts });
    return { service, clock, calls };
}

async function drain(service, clock, rounds = 20) {
    for (let i = 0; i < rounds; i++) {
        await service.tick();
        await Promise.allSettled([...service._inflight]);
        clock.advance(20);
    }
}

describe('BatchService', () => {
    test('upload → create → every line runs as the creator → output file in order; only the owner sees it', async () => {
        const { service, clock, calls } = setup({ concurrency: 2 });
        const file = await service.uploadFile({ purpose: 'batch', filename: 'in.jsonl', content: Buffer.from(jsonl([line('a', 'uno'), line('b', 'dos'), line('c', 'tres')])) }, md('ana', ['dev']));
        expect(file).toMatchObject({ object: 'file', purpose: 'batch', filename: 'in.jsonl' });
        const batch = await service.createBatch({ input_file_id: file.id, endpoint: '/v1/chat/completions', completion_window: '24h', metadata: { job: 'x' } }, md('ana', ['dev']));
        expect(batch).toMatchObject({ status: 'in_progress', request_counts: { total: 3, completed: 0, failed: 0 }, metadata: { job: 'x' } });
        await drain(service, clock);
        expect(calls.map(c => c.metadata.origin)).toEqual(Array(3).fill({ username: 'ana', roles: ['dev'] }));
        const done = await service.getBatch(batch.id, md('ana'));
        expect(done).toMatchObject({ status: 'completed', request_counts: { total: 3, completed: 3, failed: 0 }, error_file_id: null });
        const out = (await service.fileContent(done.output_file_id, md('ana'))).trim().split('\n').map(JSON.parse);
        expect(out.map(o => [o.custom_id, o.response.status_code, o.response.body.echo])).toEqual([['a', 200, 'uno'], ['b', 200, 'dos'], ['c', 200, 'tres']]);
        await expect(service.getBatch(batch.id, md('beto'))).rejects.toMatchObject({ httpStatus: 404 });
        await expect(service.fileContent(done.output_file_id, md('beto'))).rejects.toMatchObject({ httpStatus: 404 });
        expect((await service.getBatch(batch.id, md('admin', ['ops']))).id).toBe(batch.id);
        expect((await service.listBatches({}, md('beto'))).data).toEqual([]);
    });

    test('transient errors are retried (Retry-After honoured); permanent ones go to the error file', async () => {
        let attempts = 0;
        const { service, clock } = setup({
            executor: async (endpoint, body) => {
                if (body.messages[0].content === 'flaky' && attempts++ < 1) return { statusCode: 429, body: { error: { message: 'slow down' } }, headers: { 'retry-after': '1' } };
                if (body.messages[0].content === 'bad') return { statusCode: 400, body: { error: { message: 'nope', code: 'CONTENT_POLICY_VIOLATION' } }, headers: {} };
                return { statusCode: 200, body: { ok: true }, headers: {} };
            },
        });
        const file = await service.uploadFile({ purpose: 'batch', content: jsonl([line('f', 'flaky'), line('b', 'bad')]) }, md('ana'));
        const batch = await service.createBatch({ input_file_id: file.id, endpoint: '/v1/chat/completions' }, md('ana'));
        await drain(service, clock, 5);
        expect((await service.getBatch(batch.id, md('ana'))).status).toBe('in_progress'); // waiting out Retry-After (1 s)
        clock.advance(1000);
        await drain(service, clock, 5);
        const done = await service.getBatch(batch.id, md('ana'));
        expect(done).toMatchObject({ status: 'completed', request_counts: { total: 2, completed: 1, failed: 1 } });
        const [err] = (await service.fileContent(done.error_file_id, md('ana'))).trim().split('\n').map(JSON.parse);
        expect(err).toMatchObject({ custom_id: 'b', response: { status_code: 400 }, error: null });
    });

    test('cancel drops pending lines; the window ending expires what did not run', async () => {
        const gate = { open: false };
        const { service, clock } = setup({ concurrency: 1, executor: async () => (gate.open ? { statusCode: 200, body: {}, headers: {} } : new Promise(() => {})) });
        const file = await service.uploadFile({ purpose: 'batch', content: jsonl([line('1'), line('2'), line('3')]) }, md('ana'));
        const b1 = await service.createBatch({ input_file_id: file.id, endpoint: '/v1/chat/completions' }, md('ana'));
        await service.tick(); // line 1 runs forever (stuck worker)
        expect((await service.cancelBatch(b1.id, md('ana'))).status).toBe('cancelling');
        clock.advance(5 * 60 * 1000 + 1); // the stuck line's lease runs out
        await service.tick(); await service.tick();
        const cancelled = await service.getBatch(b1.id, md('ana'));
        expect(cancelled).toMatchObject({ status: 'cancelled', request_counts: { total: 3, completed: 0, failed: 3 } });
        const errs = (await service.fileContent(cancelled.error_file_id, md('ana'))).trim().split('\n').map(JSON.parse);
        expect(errs.map(e => e.error.code)).toEqual(['batch_cancelled', 'batch_cancelled', 'batch_cancelled']);

        gate.open = true;
        const s2 = setup({ concurrency: 1 });
        const f2 = await s2.service.uploadFile({ purpose: 'batch', content: jsonl([line('x'), line('y')]) }, md('ana'));
        const b2 = await s2.service.createBatch({ input_file_id: f2.id, endpoint: '/v1/chat/completions' }, md('ana'));
        s2.clock.advance(24 * 3600 * 1000 + 1);
        await drain(s2.service, s2.clock, 3);
        const expired = await s2.service.getBatch(b2.id, md('ana'));
        expect(expired.status).toBe('expired');
        expect((await s2.service.fileContent(expired.error_file_id, md('ana'))).match(/batch_expired/g)).toHaveLength(2);
    });

    test('validation: file contents, lines vs endpoint, identity required', async () => {
        const { service } = setup({ maxLines: 2 });
        await expect(service.uploadFile({ purpose: 'batch', content: 'not json' }, md('ana'))).rejects.toMatchObject({ httpStatus: 400, details: { line: 1 } });
        await expect(service.uploadFile({ purpose: 'fine-tune', content: '{}' }, md('ana'))).rejects.toMatchObject({ httpStatus: 400 });
        await expect(service.uploadFile({ purpose: 'batch', content: jsonl([{}, {}, {}]) }, md('ana'))).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
        await expect(service.uploadFile({ purpose: 'batch', content: '{}' }, {})).rejects.toMatchObject({ httpStatus: 403 });
        const f = await service.uploadFile({ purpose: 'batch', content: jsonl([line('a', 'x', '/v1/embeddings'), line('a')]) }, md('ana'));
        await expect(service.createBatch({ input_file_id: f.id, endpoint: '/v1/chat/completions' }, md('ana'))).rejects.toMatchObject({ details: { line: 1 } });
        const dup = await service.uploadFile({ purpose: 'batch', content: jsonl([line('a'), line('a')]) }, md('ana'));
        await expect(service.createBatch({ input_file_id: dup.id, endpoint: '/v1/chat/completions' }, md('ana'))).rejects.toThrow(/duplicated custom_id/);
        await expect(service.createBatch({ input_file_id: dup.id, endpoint: '/v1/completions' }, md('ana'))).rejects.toMatchObject({ httpStatus: 400 });
        await expect(service.createBatch({ input_file_id: dup.id, endpoint: '/v1/chat/completions' }, md('beto'))).rejects.toMatchObject({ httpStatus: 404 });
    });
});
