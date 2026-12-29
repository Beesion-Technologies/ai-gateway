// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const LoggingResolver = require('./LoggingResolver');
const ConsoleLogger = require('../output/logging/ConsoleLogger');
const PinoLogger = require('../output/logging/PinoLogger');
const Log = require('../../application/helper/Log');

describe('LoggingResolver', () => {
    afterEach(() => Log.configure(null));

    test('defaults to console', () => {
        expect(LoggingResolver.build({})).toBeInstanceOf(ConsoleLogger);
        expect(LoggingResolver.build()).toBeInstanceOf(ConsoleLogger);
    });

    test('builds pino (case-insensitive)', () => {
        expect(LoggingResolver.build({ adapter: 'PINO', level: 'debug' })).toBeInstanceOf(PinoLogger);
    });

    test('unknown adapter lists the available ones', () => {
        expect(() => LoggingResolver.build({ adapter: 'syslog' })).toThrow(/Unknown logging adapter "syslog". Available: console, pino/);
    });

    test('a registry can add adapters', () => {
        const custom = { log() {}, isLevelEnabled() { return true; } };
        const registry = new Map([['custom', () => custom]]);
        expect(LoggingResolver.build({ adapter: 'custom' }, registry)).toBe(custom);
    });

    test('configure() installs the adapter in Log only when a block is present', () => {
        const before = Log.adapter;
        expect(LoggingResolver.configure(undefined)).toBeNull();
        expect(Log.adapter).toBe(before);

        const installed = LoggingResolver.configure({ adapter: 'console', level: 'warn' });
        expect(installed).toBeInstanceOf(ConsoleLogger);
        expect(Log.adapter).toBe(installed);
    });
});
