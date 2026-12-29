// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const Log = require('./Log');

function recordingAdapter() {
    const lines = [];
    return {
        lines,
        log: (level, module, msg, fields) => lines.push({ level, module, msg, fields }),
        isLevelEnabled: (level) => level !== 'trace',
    };
}

describe('Log', () => {
    afterEach(() => Log.configure(null));

    test('get() returns one logger per module', () => {
        expect(Log.get('A')).toBe(Log.get('A'));
        expect(Log.get('A')).not.toBe(Log.get('B'));
    });

    test('forwards to the adapter configured at call time (not at get() time)', () => {
        const log = Log.get('Early');
        const adapter = recordingAdapter();
        Log.configure(adapter);
        log.info('hello', { a: 1 });
        expect(adapter.lines).toEqual([{ level: 'info', module: 'Early', msg: 'hello', fields: { a: 1 } }]);
    });

    test('normalizes fields: Error → { err }, scalar → { value }, none → undefined', () => {
        const adapter = recordingAdapter();
        Log.configure(adapter);
        const err = new Error('boom');
        Log.get('M').error('failed', err);
        Log.get('M').warn('count', 3);
        Log.get('M').debug('plain');
        expect(adapter.lines[0].fields).toEqual({ err });
        expect(adapter.lines[1].fields).toEqual({ value: 3 });
        expect(adapter.lines[2].fields).toBeUndefined();
    });

    test('never throws when the adapter fails', () => {
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        Log.configure({ log: () => { throw new Error('broken'); }, isLevelEnabled: () => { throw new Error('broken'); } });
        expect(() => Log.get('M').info('x')).not.toThrow();
        expect(Log.get('M').isLevelEnabled('debug')).toBe(true);
        expect(spy).toHaveBeenCalledWith('[Log] logging adapter failed: broken');
        spy.mockRestore();
    });

    test('defaults to the console with the historical "[Module] msg" format', () => {
        const spy = jest.spyOn(console, 'log').mockImplementation(() => {});
        Log.get('Orchestrator').info('started');
        expect(spy).toHaveBeenCalledWith('[Orchestrator] started');
        spy.mockRestore();
    });

    test('isLevelEnabled() asks the adapter', () => {
        Log.configure(recordingAdapter());
        expect(Log.get('M').isLevelEnabled('trace')).toBe(false);
        expect(Log.get('M').isLevelEnabled('info')).toBe(true);
    });
});
