// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const ConsoleLogger = require('./ConsoleLogger');

function fakeConsole() {
    return { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

describe('ConsoleLogger', () => {
    test('writes "[Module] msg" through the matching console method', () => {
        const out = fakeConsole();
        const logger = new ConsoleLogger({ console: out });
        logger.log('info', 'A', 'info msg');
        logger.log('warn', 'A', 'warn msg');
        logger.log('error', 'A', 'error msg');
        logger.log('info', null, 'no module');
        expect(out.log).toHaveBeenCalledWith('[A] info msg');
        expect(out.warn).toHaveBeenCalledWith('[A] warn msg');
        expect(out.error).toHaveBeenCalledWith('[A] error msg');
        expect(out.log).toHaveBeenCalledWith('no module');
    });

    test('appends explicit fields; a lone error is printed as the error itself', () => {
        const out = fakeConsole();
        const logger = new ConsoleLogger({ console: out });
        const err = new Error('boom');
        logger.log('info', 'A', 'with fields', { taskId: 't1' });
        logger.log('error', 'A', 'failed', { err });
        expect(out.log).toHaveBeenCalledWith('[A] with fields', { taskId: 't1' });
        expect(out.error).toHaveBeenCalledWith('[A] failed', err);
    });

    test('filters by level, with per-module overrides', () => {
        const out = fakeConsole();
        const logger = new ConsoleLogger({ level: 'warn', levels: { Chatty: 'debug' }, console: out });
        logger.log('info', 'Quiet', 'dropped');
        logger.log('debug', 'Chatty', 'kept');
        logger.log('trace', 'Chatty', 'dropped');
        expect(out.log).toHaveBeenCalledTimes(1);
        expect(out.log).toHaveBeenCalledWith('[Chatty] kept');
        expect(logger.isLevelEnabled('error', 'Quiet')).toBe(true);
    });

    test('rejects an unknown per-module level at construction', () => {
        expect(() => new ConsoleLogger({ levels: { A: 'verbose' } })).toThrow(/invalid level "verbose"/);
    });
});
