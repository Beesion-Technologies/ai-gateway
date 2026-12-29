// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * HealthChecks — the readiness checks of a process, derived from its config: one per
 * external dependency it actually uses. Shared by the gateway, the agent
 * server and the MCP REST server.
 *
 *   mongodb   critical   when any persistence usecase uses mongodb    (listCollections)
 *   redis     critical   when any usecase uses redis                  (PING, own lazy client)
 *   clickhouse           usage records on ClickHouse                  (GET /ping)
 *   qdrant               semantic cache                               (GET /readyz)
 *   openbao   critical   security.secrets.provider openbao            (GET /v1/sys/health)
 *   detector:<name>      guardrail detectors with a url (hf-classifier) — critical when their policy is failMode closed
 */
const axios = require('axios');

const usesAdapter = (cfg, name) => Object.values(cfg?.persistence?.usecases ?? {})
    .some(u => String(u?.adapter ?? '').toLowerCase() === name)
    || ['document', 'conversation', 'trace', 'approval', 'session'].some(k => String(cfg?.persistence?.[k] ?? '').toLowerCase() === name);

function check(name, critical, fn) {
    return { name, critical, check: fn };
}

module.exports = {
    /**
     * @param {object} cfg - the resolved config (connections already parsed)
     * @param {object} [deps] - { http, mongo, redisClientFactory, endpointOf } (tests)
     * @returns {object[]} IHealthCheck list
     */
    fromConfig(cfg = {}, { http = axios, mongo = null, redisClientFactory = null, endpointOf = (n, u) => u } = {}) {
        const checks = [];
        const conns = cfg.persistence?.connections ?? {};
        const timeout = 2000;

        if (conns.mongodb && usesAdapter(cfg, 'mongodb')) {
            checks.push(check('mongodb', true, async () => {
                const m = mongo ?? require('@beesionllc/commons').BlzMongodb;
                const r = await m.mongodbConnectionHealthCheck(conns.mongodb);
                if (r?.status !== 'ok') throw new Error(r?.message ?? 'unreachable');
            }));
        }
        if (conns.redis && usesAdapter(cfg, 'redis')) {
            let client = null;
            checks.push(check('redis', true, async () => {
                client ??= (redisClientFactory ?? require('../output/repository/counter/RedisCounterStore.js')._createClient)(conns.redis);
                const pong = await client.ping();
                if (pong !== 'PONG') throw new Error(`unexpected reply ${pong}`);
            }));
        }
        const usage = cfg.persistence?.usecases?.usage;
        if (String(usage?.adapter ?? '').toLowerCase() === 'clickhouse' && conns.clickhouse?.url) {
            checks.push(check('clickhouse', false, async () => { await http.get(`${conns.clickhouse.url.replace(/\/+$/, '')}/ping`, { timeout }); }));
        }
        const sem = cfg.persistence?.usecases?.semanticCache;
        if (cfg.cache?.semantic?.enabled && String(sem?.adapter ?? '').toLowerCase() === 'qdrant' && conns.qdrant?.url) {
            checks.push(check('qdrant', false, async () => { await http.get(`${conns.qdrant.url.replace(/\/+$/, '')}/readyz`, { timeout }); }));
        }
        if (cfg.security?.secrets?.provider === 'openbao' && conns.openbao?.url) {
            // 200 = unsealed and active; 429 = unsealed standby (fine for transit through the active node).
            checks.push(check('openbao', true, async () => {
                await http.get(`${conns.openbao.url.replace(/\/+$/, '')}/v1/sys/health`, { timeout, validateStatus: s => s === 200 || s === 429 });
            }));
        }
        for (const [policyName, policy] of Object.entries(cfg.guardrails?.policies ?? {})) {
            for (const d of policy?.detectors ?? []) {
                if (!d?.url) continue;
                const name = `detector:${d.name ?? d.type}`;
                if (checks.some(c => c.name === name)) continue;
                const url = endpointOf(d.name ?? d.type, d.url);
                checks.push(check(name, policy.failMode === 'closed', async () => { await http.get(`${String(url).replace(/\/+$/, '').replace(/\/predict$/, '')}/health`, { timeout }); }));
            }
        }
        return checks;
    },
};
