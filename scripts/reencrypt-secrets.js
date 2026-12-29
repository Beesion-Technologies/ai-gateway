#!/usr/bin/env node
// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Re-encrypts stored secrets in the current format: with an external secrets provider
 * (security.secrets.provider: openbao), everything not yet encrypted by it; without one,
 * every value still in the legacy CryptoJS AES format → AES-256-GCM (`v2:`). Covers Tenant
 * LLM provider keys and the readable copies of personal API keys. Values already in the
 * current format are skipped, so it can run again safely. Personal key hashes cannot be
 * re-hashed (one-way): legacy ones keep authenticating and become `h2:` when rotated. Secure Data vault entries are not migrated: they belong to running
 * tasks and expire with them (they keep decrypting with the old secret meanwhile).
 *
 *   node scripts/reencrypt-secrets.js path/to/gateway.config.yaml
 *
 * Needs the same environment as the gateway (persistence.connections, the OpenBao
 * connection and security.apiKeyEncryptionSecret to read the old values).
 */
const fs = require('fs');
const yaml = require('js-yaml');
const GatewayFactory = require('../src/blz-ai-gateway/infraestructure/build/GatewayFactory.js');
const Helpers = require('@blazedpath/commons').Helpers;

async function main() {
    const file = process.argv[2];
    if (!file) { console.error('usage: node scripts/reencrypt-secrets.js <gateway.config.yaml>'); process.exit(2); }
    const gf = new GatewayFactory({ config: yaml.load(fs.readFileSync(file, 'utf8')), helpers: Helpers });
    if ((!gf.config?.security?.secrets?.provider || gf.config.security.secrets.provider === 'config') && gf.config?.security?.encryptionFormat === 'legacy') {
        console.error('security.encryptionFormat is legacy and no secrets provider is set: nothing to migrate to'); process.exit(2);
    }
    const tenants = gf.buildTenantService();
    const t = await tenants.reencryptAll();
    console.log(`tenant LLM keys re-encrypted: ${t.keys} (tenants scanned: ${t.tenants})`);
    if (gf.hasUsecase('account')) {
        const ids = (await tenants.list()).map(x => x.id);
        const a = await gf.buildAccountService().reencryptAll(ids);
        console.log(`personal API keys re-encrypted: ${a.keys} (accounts scanned: ${a.accounts})`);
    }
    process.exit(0);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
