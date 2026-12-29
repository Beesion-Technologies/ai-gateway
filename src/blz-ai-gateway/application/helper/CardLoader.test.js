// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadCard } = require('./CardLoader');

function tempCardPath(content) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'card-loader-test-'));
    const file = path.join(dir, 'Adapter.card.yaml');
    if (content !== undefined) fs.writeFileSync(file, content, 'utf8');
    return file;
}

describe('CardLoader', () => {
    test('loads and parses a card YAML file', () => {
        const file = tempCardPath('id: Test\nname: Test Adapter\n');

        expect(loadCard(file)).toEqual({ id: 'Test', name: 'Test Adapter' });
    });

    test('returns null when the file does not exist', () => {
        const missing = tempCardPath(); // directory created, file never written

        expect(loadCard(missing)).toBeNull();
    });

    test('caches the result by absolute path — a second call does not re-read the file', () => {
        const file = tempCardPath('id: Test\n');
        const readSpy = jest.spyOn(fs, 'readFileSync');

        loadCard(file);
        const callsAfterFirstLoad = readSpy.mock.calls.length;
        loadCard(file);

        expect(readSpy.mock.calls.length).toBe(callsAfterFirstLoad);
        readSpy.mockRestore();
    });

    test('two different paths are cached independently', () => {
        const fileA = tempCardPath('id: A\n');
        const fileB = tempCardPath('id: B\n');

        expect(loadCard(fileA)).toEqual({ id: 'A' });
        expect(loadCard(fileB)).toEqual({ id: 'B' });
    });
});
