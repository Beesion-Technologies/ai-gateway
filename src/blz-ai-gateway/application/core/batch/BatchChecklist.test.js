// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// "Batch: archivo de 100 líneas, 2 réplicas — cada línea corre una sola
// vez; archivo de salida; cancelar funciona". Two BatchService instances (replicas) share one store
// and tick concurrently, as two pods sharing MongoDB do.
const BatchService = require('./BatchService');
const { MemoryBatchRepository } = require('../../../infraestructure/output/repository/batch/BatchRepositories');

const md = (username, roles = []) => ({ origin: { username, roles } });
const jsonl = (rows) => rows.map(r => JSON.stringify(r)).join('\n');
const line = (id) => ({ custom_id: id, method: 'POST', url: '/v1/chat/completions', body: { model: 'm', messages: [{ role: 'user', content: id }] } });
const tickAway = () => new Promise(r => setImmediate(r));

function replicas({ executor, concurrency = 4 } = {}) {
    let now = 1_000_000;
    const clock = { now: () => now, advance: (ms) => { now += ms; } };
    const repository = new MemoryBatchRepository();
    const runs = [];
    const exec = executor ?? (async (endpoint, body, metadata) => {
        runs.push(body.messages[0].content);
        await tickAway(); // yield, so the replicas interleave
        return { statusCode: 200, body: { echo: body.messages[0].content }, headers: {} };
    });
    const make = () => new BatchService({ repository, executor: exec, now: clock.now, retryBaseMs: 10, concurrency });
    return { a: make(), b: make(), clock, runs, repository };
}

async function drainBoth(a, b, clock, rounds = 60) {
    for (let i = 0; i < rounds; i++) {
        await Promise.all([a.tick(), b.tick()]);
        await Promise.allSettled([...a._inflight, ...b._inflight]);
        clock.advance(20);
    }
}

describe('Batch with two replicas sharing the store', () => {
    test('Batch: 100 lines, 2 replicas → every line runs exactly once; one output file, in input order', async () => {
        const { a, b, clock, runs } = replicas();
        const ids = Array.from({ length: 100 }, (_, i) => `l${String(i).padStart(3, '0')}`);
        const file = await a.uploadFile({ purpose: 'batch', filename: 'in.jsonl', content: Buffer.from(jsonl(ids.map(line))) }, md('ana'));
        const batch = await a.createBatch({ input_file_id: file.id, endpoint: '/v1/chat/completions', completion_window: '24h' }, md('ana'));

        await drainBoth(a, b, clock);

        expect(runs).toHaveLength(100);
        expect(new Set(runs).size).toBe(100); // no line ran twice
        const fromA = await a.getBatch(batch.id, md('ana'));
        const fromB = await b.getBatch(batch.id, md('ana'));
        expect(fromA).toMatchObject({ status: 'completed', request_counts: { total: 100, completed: 100, failed: 0 }, error_file_id: null });
        expect(fromB.output_file_id).toBe(fromA.output_file_id); // a single finalizer wrote it
        const out = (await b.fileContent(fromA.output_file_id, md('ana'))).trim().split('\n').map(JSON.parse);
        expect(out.map(o => o.custom_id)).toEqual(ids);
        expect(out.every(o => o.response.status_code === 200 && o.response.body.echo === o.custom_id)).toBe(true);
        const outputs = (await a.listFiles({}, md('ana'))).data.filter(f => f.purpose === 'batch_output');
        expect(outputs).toHaveLength(1);
    });

    test('Batch: cancelled from the other replica → pending lines never run, the rest are reported once', async () => {
        let release;
        const gate = new Promise(r => { release = r; });
        const runs = [];
        const { a, b, clock } = replicas({
            concurrency: 2,
            executor: async (endpoint, body) => {
                runs.push(body.messages[0].content);
                await gate; // the first lines stay in flight while the batch is cancelled
                return { statusCode: 200, body: {}, headers: {} };
            },
        });
        const ids = Array.from({ length: 10 }, (_, i) => `c${i}`);
        const file = await a.uploadFile({ purpose: 'batch', content: jsonl(ids.map(line)) }, md('ana'));
        const batch = await a.createBatch({ input_file_id: file.id, endpoint: '/v1/chat/completions' }, md('ana'));
        await a.tick(); // replica A takes 2 lines
        const started = runs.length;
        expect(started).toBe(2);

        expect((await b.cancelBatch(batch.id, md('ana'))).status).toBe('cancelling');
        release();
        await drainBoth(a, b, clock, 10);

        expect(runs).toHaveLength(started); // nothing new started after the cancel
        const done = await b.getBatch(batch.id, md('ana'));
        expect(done.status).toBe('cancelled');
        expect(done.request_counts.total).toBe(10);
        expect(done.request_counts.completed + done.request_counts.failed).toBe(10);
        const errors = done.error_file_id ? (await a.fileContent(done.error_file_id, md('ana'))).trim().split('\n').map(JSON.parse) : [];
        const output = done.output_file_id ? (await a.fileContent(done.output_file_id, md('ana'))).trim().split('\n').map(JSON.parse) : [];
        const reported = [...errors, ...output].map(r => r.custom_id).sort();
        expect(reported).toEqual([...ids].sort()); // every line reported exactly once
        expect(errors.filter(e => e.error?.code === 'batch_cancelled').length).toBeGreaterThanOrEqual(8);
    });
});
