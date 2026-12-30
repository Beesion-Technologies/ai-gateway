// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ShortCache = require('./ShortCache.js');

const repo = () => ({
    reads: 0, value: { roles: ['a'] },
    async get(id) { this.reads++; await null; return id === 'none' ? null : this.value; },
    async save(value) { this.value = value; },
    async fail() { throw new Error('down'); },
});

describe('ShortCache.reads', () => {
    test('concurrent and repeated reads are one, and a write is seen at once', async () => {
        const store = repo();
        const cached = ShortCache.reads(store, ['get'], { ttlMs: 1000 });
        await Promise.all(Array.from({ length: 50 }, () => cached.get('x')));
        await cached.get('x');
        expect(store.reads).toBe(1);
        await cached.save({ roles: [] });
        expect(await cached.get('x')).toEqual({ roles: [] });
        await expect(cached.fail()).rejects.toThrow('down');
        await cached.get('x');
        expect(store.reads).toBe(3);
    });

    test('a read that was in flight when something was written is not kept', async () => {
        let answer;
        const store = { value: 'old', get: () => new Promise(r => { const v = store.value; answer = () => r(v); }), async revoke() { store.value = 'new'; } };
        const cached = ShortCache.reads(store, ['get'], { ttlMs: 1000 });
        const before = cached.get('k');
        await null;
        const late = answer;
        await cached.revoke();
        const after = cached.get('k');
        await null;
        late(); answer();
        expect([await before, await after]).toEqual(['old', 'new']);
        const again = cached.get('k');
        expect(await again).toBe('new');
    });

    test('"not found" and failures are not kept, entries expire and are limited, and ttlMs 0 is no cache', async () => {
        const store = repo();
        const cached = ShortCache.reads(store, ['get'], { ttlMs: 1000 });
        await cached.get('none'); await cached.get('none');
        expect(store.reads).toBe(2);
        let now = 0;
        const cache = new ShortCache({ ttlMs: 10, max: 3, now: () => now });
        for (let i = 0; i < 10; i++) await cache.get(i, async () => i);
        expect(cache.size).toBeLessThanOrEqual(3);
        now = 20;
        expect(await cache.get(9, async () => 'read again')).toBe('read again');
        expect(ShortCache.reads(store, ['get'], { ttlMs: 0 })).toBe(store);
    });
});
