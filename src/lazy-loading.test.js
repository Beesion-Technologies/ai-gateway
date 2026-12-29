// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const { execFileSync } = require('child_process');

// Ported from @beesionllc/commons' src/lazy-loading.test.js (the BlzAi cases).
// Runs in a fresh node process: jest's own module registry doesn't reflect what a real
// `require()` of this package would leave in require.cache.
const loadedPackages = function (script) {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
        if (key.startsWith('NAVIGATION_INFO_') || key.startsWith('OTEL_') || key === 'SECURITY_REDIS_CACHE') delete env[key];
    }
    const out = execFileSync(process.execPath, ['-e', `
        ${script}
        const packages = new Set();
        for (const file of Object.keys(require.cache)) {
            const i = file.lastIndexOf('node_modules/');
            if (i < 0) continue;
            const parts = file.slice(i + 'node_modules/'.length).split('/');
            packages.add(parts[0].startsWith('@') ? parts[0] + '/' + parts[1] : parts[0]);
        }
        process.stdout.write(JSON.stringify([...packages]));
    `], { cwd: __dirname, env, encoding: 'utf8' });
    return JSON.parse(out);
};

// Packages that must only load once the feature that needs them is configured or called.
const OPT_IN_PACKAGES = [
    'mongodb', 'ioredis', 'got', '@azure/msal-node', 'zod', 'handlebars', 'kafkajs', 'nats',
    'openai', '@anthropic-ai/sdk', '@google/generative-ai', '@modelcontextprotocol/sdk',
    'ws', 'eventsource', 'jose', 'mammoth', 'pdf-parse-new', 'jsonata', 'axios', '@hapi/hapi',
    '@opentelemetry/sdk-node', '@opentelemetry/auto-instrumentations-node'
];

describe('lazy loading', () => {
    test('requiring the package loads no third-party package (not even @beesionllc/commons)', () => {
        expect(loadedPackages(`require('./index.js');`)).toEqual([]);
    });

    test('buildSwaggerFromFunctions loads none of the MCP/LLM stack', () => {
        const loaded = loadedPackages(`
            require('./index.js').buildSwaggerFromFunctions({});
        `);
        expect(loaded.filter(p => OPT_IN_PACKAGES.includes(p))).toEqual([]);
    });
});
