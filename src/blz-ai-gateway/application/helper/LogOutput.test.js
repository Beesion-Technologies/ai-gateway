// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const LogOutput = require('./LogOutput');
const ConsoleLogger = require('../../infraestructure/output/logging/ConsoleLogger');
const PinoLogger = require('../../infraestructure/output/logging/PinoLogger');

describe('LogOutput — stdout reserved by a stdio protocol transport', () => {
    afterEach(() => { LogOutput._reset(); jest.restoreAllMocks(); });

    test('stream() follows the configured output until stdout is reserved', () => {
        expect(LogOutput.stream()).toBe(process.stdout);
        expect(LogOutput.stream('stderr')).toBe(process.stderr);
        LogOutput.reserveStdout();
        expect(LogOutput.isStdoutReserved()).toBe(true);
        expect(LogOutput.stream('stdout')).toBe(process.stderr);
    });

    test('ConsoleLogger: info goes to stdout, then to stderr once reserved', () => {
        const out = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
        const logger = new ConsoleLogger({ console: out });
        logger.log('info', 'A', 'before');
        LogOutput.reserveStdout();
        logger.log('info', 'A', 'after');
        logger.log('warn', 'A', 'warned');
        expect(out.log).toHaveBeenCalledWith('[A] before');
        expect(out.error).toHaveBeenCalledWith('[A] after');
        expect(out.error).toHaveBeenCalledWith('[A] warned');
        expect(out.warn).not.toHaveBeenCalled();
    });

    test('ConsoleLogger with output: stderr never uses stdout', () => {
        const out = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
        new ConsoleLogger({ output: 'stderr', console: out }).log('info', 'A', 'x');
        expect(out.log).not.toHaveBeenCalled();
        expect(out.error).toHaveBeenCalledWith('[A] x');
    });

    test('PinoLogger built before the reservation still moves to stderr', () => {
        const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
        const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const logger = new PinoLogger();
        logger.log('info', 'A', 'before');
        LogOutput.reserveStdout();
        logger.log('info', 'A', 'after');
        const onStdout = stdout.mock.calls.map(c => String(c[0])).filter(s => s.includes('"module":"A"'));
        const onStderr = stderr.mock.calls.map(c => String(c[0])).filter(s => s.includes('"module":"A"'));
        expect(onStdout).toHaveLength(1);
        expect(onStdout[0]).toContain('"msg":"before"');
        expect(onStderr).toHaveLength(1);
        expect(onStderr[0]).toContain('"msg":"after"');
    });
});
