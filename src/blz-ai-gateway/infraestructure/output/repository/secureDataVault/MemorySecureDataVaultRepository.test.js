// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const MemorySecureDataVaultRepository = require('./MemorySecureDataVaultRepository');

describe('MemorySecureDataVaultRepository', () => {
    afterEach(() => jest.useRealTimers());

    test('stores, reads and deletes per scope', async () => {
        const repo = new MemorySecureDataVaultRepository();
        await repo.save('t1', 'cipher-1', 60);
        expect(await repo.get('t1')).toBe('cipher-1');
        expect(await repo.get('t2')).toBeNull();
        await repo.delete('t1');
        expect(await repo.get('t1')).toBeNull();
    });

    test('entries expire after their TTL', async () => {
        jest.useFakeTimers();
        const repo = new MemorySecureDataVaultRepository();
        await repo.save('t1', 'cipher-1', 10);
        jest.advanceTimersByTime(9_000);
        expect(await repo.get('t1')).toBe('cipher-1');
        jest.advanceTimersByTime(2_000);
        expect(await repo.get('t1')).toBeNull();
    });
});
