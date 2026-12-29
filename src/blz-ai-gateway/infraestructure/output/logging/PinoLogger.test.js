// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const { Writable } = require('stream');
const PinoLogger = require('./PinoLogger');
const RequestContext = require('../../../application/helper/RequestContext');

function capture() {
    const lines = [];
    const destination = new Writable({
        write(chunk, _enc, cb) {
            for (const line of chunk.toString().split('\n')) if (line.trim()) lines.push(JSON.parse(line));
            cb();
        },
    });
    return { lines, destination };
}

describe('PinoLogger', () => {
    test('one JSON object per line with level label, time, service, module and msg', () => {
        const { lines, destination } = capture();
        const logger = new PinoLogger({ service: 'gw-test', destination });
        logger.log('info', 'Orchestrator', 'task started', { taskId: 't1' });
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({ level: 'info', service: 'gw-test', module: 'Orchestrator', msg: 'task started', taskId: 't1' });
        expect(new Date(lines[0].time).toISOString()).toBe(lines[0].time);
    });

    test('adds correlation_id/transport/route from the request context', async () => {
        const { lines, destination } = capture();
        const logger = new PinoLogger({ destination });
        await RequestContext.run({ correlationId: 'req-1', transport: 'http', route: 'POST /llm/call' }, async () => {
            await Promise.resolve();
            logger.log('info', 'M', 'inside');
        });
        logger.log('info', 'M', 'outside');
        expect(lines[0]).toMatchObject({ correlation_id: 'req-1', transport: 'http', route: 'POST /llm/call' });
        expect(lines[1].correlation_id).toBeUndefined();
    });

    test('redacts secrets as a safety net', () => {
        const { lines, destination } = capture();
        const logger = new PinoLogger({ destination });
        logger.log('warn', 'M', 'oops', {
            apiKey: 'sk-1', headers: { authorization: 'Bearer x', 'x-api-key': 'k' }, nested: { password: 'p', token: 't' }, keep: 'ok',
        });
        expect(lines[0]).toMatchObject({
            apiKey: '[REDACTED]',
            headers: { authorization: '[REDACTED]', 'x-api-key': '[REDACTED]' },
            nested: { password: '[REDACTED]', token: '[REDACTED]' },
            keep: 'ok',
        });
    });

    test('serializes errors under err with type, message and stack', () => {
        const { lines, destination } = capture();
        new PinoLogger({ destination }).log('error', 'M', 'failed', { err: new TypeError('boom') });
        expect(lines[0].err).toMatchObject({ type: 'TypeError', message: 'boom' });
        expect(lines[0].err.stack).toContain('boom');
    });

    test('filters by level with per-module overrides', () => {
        const { lines, destination } = capture();
        const logger = new PinoLogger({ level: 'warn', levels: { Chatty: 'debug' }, destination });
        logger.log('info', 'Quiet', 'dropped');
        logger.log('debug', 'Chatty', 'kept');
        logger.log('trace', 'Chatty', 'dropped');
        expect(lines.map(l => l.msg)).toEqual(['kept']);
    });
});
