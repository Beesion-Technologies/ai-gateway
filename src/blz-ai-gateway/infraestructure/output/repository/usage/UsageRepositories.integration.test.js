// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
/**
 * The IUsageRepository contract against real stores. Skipped unless the
 * connection env vars are set (same JSON shape as persistence.connections):
 *
 *   USAGE_IT_MONGODB_CONNECTION='{"url":"mongodb://localhost:27017","db":"usage_it","ssl":false}'
 *   USAGE_IT_CLICKHOUSE_CONNECTION='{"url":"http://localhost:8123","database":"default"}'
 *
 * Each test uses a fresh collection/table, so it never touches real data.
 * Run with --forceExit (the MongoDB client keeps the process alive). Verified
 * against mongo:7 and clickhouse/clickhouse-server:24.8:
 *
 *   npx jest src/blz-ai/…/UsageRepositories.integration.test.js --forceExit
 */
const { describeUsageRepositoryContract } = require('./UsageRepository.contract');
const MongoDbUsageRepository = require('./MongoDbUsageRepository');
const ClickHouseUsageRepository = require('./ClickHouseUsageRepository');

const mongo = process.env.USAGE_IT_MONGODB_CONNECTION ? JSON.parse(process.env.USAGE_IT_MONGODB_CONNECTION) : null;
const clickhouse = process.env.USAGE_IT_CLICKHOUSE_CONNECTION ? JSON.parse(process.env.USAGE_IT_CLICKHOUSE_CONNECTION) : null;
let n = 0;
const unique = (prefix) => `${prefix}_${Date.now()}_${process.pid}_${n++}`;

if (mongo) {
    describeUsageRepositoryContract('MongoDbUsageRepository (real MongoDB)', async () => new MongoDbUsageRepository(mongo, unique('UsageIt')).init());
} else {
    test.skip('MongoDbUsageRepository (real MongoDB) — set USAGE_IT_MONGODB_CONNECTION', () => {});
}

if (clickhouse) {
    describeUsageRepositoryContract('ClickHouseUsageRepository (real ClickHouse)', async () => {
        const repo = await new ClickHouseUsageRepository(clickhouse, unique('usage_it')).init();
        // ClickHouse inserts are visible right away for a single-node MergeTree.
        return repo;
    });
} else {
    test.skip('ClickHouseUsageRepository (real ClickHouse) — set USAGE_IT_CLICKHOUSE_CONNECTION', () => {});
}
