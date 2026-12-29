// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzMongodb        = require('@beesionllc/commons').BlzMongodb;
const BlzUuid           = require('@beesionllc/commons').BlzUuid;
const BlzDatetimes      = require('@beesionllc/commons').BlzDatetimes;
const ITenantRepository = require('../../../../application/ports/persistence/ITenantRepository.js');

/**
 * MongoDbTenantRepository — MongoDB implementation of ITenantRepository.
 * llms values are stored exactly as given by TenantService (a ciphertext
 * string, or an {apiKey, status, errorMessage} object) — this repository has
 * no knowledge of the cipher or of what the value shape means.
 */
module.exports = class MongoDbTenantRepository extends ITenantRepository {

    /**
     * @param {object} [connection={}]
     * @param {string} [connection.uri] - MongoDB connection URI
     * @param {string} [connection.db]  - Database name
     * @param {string} prefix
     */
    constructor(connection = {}, prefix) {
        super();
        if (!prefix) throw new Error('[MongoDbTenantRepository] prefix is required');
        this._prefix    = prefix;
        this.connection = connection;
    }

    set Connection(connection) { this.connection = connection; }

    async create(name, description = '') {
        const created = BlzDatetimes.now();
        const tenant = { id: BlzUuid.uuid(), name, description: description ?? '', llms: {}, domains: [], dataProtection: null, toolTransformation: null, createdAt: created, updatedAt: created };
        await BlzMongodb.mongodbInsertOne(this.connection, `${this._prefix}Tenants`, tenant);
        return tenant;
    }

    async get(id) {
        const tenant = await BlzMongodb.mongodbFindOne(this.connection, `${this._prefix}Tenants`, { id: { $eq: id } });
        if (!tenant) throw new Error(`tenant with id ${id} not found`);
        return tenant;
    }

    async list() {
        return BlzMongodb.mongodbFind(this.connection, `${this._prefix}Tenants`, {});
    }

    async update(id, { name, description }) {
        await this.get(id);
        await BlzMongodb.mongodbUpdateOne(
            this.connection, `${this._prefix}Tenants`,
            { id: { $eq: id } },
            { $set: { name, description: description ?? '', updatedAt: BlzDatetimes.now() } }
        );
        return this.get(id);
    }

    async remove(id) {
        await this.get(id);
        await BlzMongodb.mongodbDeleteOne(this.connection, `${this._prefix}Tenants`, { id: { $eq: id } });
    }

    async setLlm(tenantId, adapterId, encryptedApiKey) {
        await this.get(tenantId);
        await BlzMongodb.mongodbUpdateOne(
            this.connection, `${this._prefix}Tenants`,
            { id: { $eq: tenantId } },
            { $set: { [`llms.${adapterId}`]: encryptedApiKey, updatedAt: BlzDatetimes.now() } }
        );
    }

    async getLlm(tenantId, adapterId) {
        const tenant = await this.get(tenantId);
        return tenant.llms?.[adapterId] ?? null;
    }

    async removeLlm(tenantId, adapterId) {
        await this.get(tenantId);
        await BlzMongodb.mongodbUpdateOne(
            this.connection, `${this._prefix}Tenants`,
            { id: { $eq: tenantId } },
            { $unset: { [`llms.${adapterId}`]: '' }, $set: { updatedAt: BlzDatetimes.now() } }
        );
    }

    async setDomains(tenantId, domains) {
        await this.get(tenantId);
        await BlzMongodb.mongodbUpdateOne(
            this.connection, `${this._prefix}Tenants`,
            { id: { $eq: tenantId } },
            { $set: { domains, updatedAt: BlzDatetimes.now() } }
        );
    }

    async setNetwork(tenantId, network) {
        await this.get(tenantId);
        await BlzMongodb.mongodbUpdateOne(
            this.connection, `${this._prefix}Tenants`,
            { id: { $eq: tenantId } },
            { $set: { network: network ? { allowedCidrs: [...network.allowedCidrs] } : null, updatedAt: BlzDatetimes.now() } }
        );
    }

    async setResidency(tenantId, residency) {
        await this.get(tenantId);
        await BlzMongodb.mongodbUpdateOne(
            this.connection, `${this._prefix}Tenants`,
            { id: { $eq: tenantId } },
            { $set: { residency: residency ? { regions: [...residency.regions] } : null, updatedAt: BlzDatetimes.now() } }
        );
    }

    async setGuardrails(tenantId, policy) {
        await this.get(tenantId);
        await BlzMongodb.mongodbUpdateOne(
            this.connection, `${this._prefix}Tenants`,
            { id: { $eq: tenantId } },
            { $set: { guardrails: policy ?? null, updatedAt: BlzDatetimes.now() } }
        );
    }

    async setDataProtection(tenantId, ref) {
        await this.get(tenantId);
        await BlzMongodb.mongodbUpdateOne(
            this.connection, `${this._prefix}Tenants`,
            { id: { $eq: tenantId } },
            { $set: { dataProtection: ref ? { configuration: ref.configuration, version: ref.version } : null, updatedAt: BlzDatetimes.now() } }
        );
    }

    async setToolTransformation(tenantId, ref) {
        await this.get(tenantId);
        await BlzMongodb.mongodbUpdateOne(
            this.connection, `${this._prefix}Tenants`,
            { id: { $eq: tenantId } },
            { $set: { toolTransformation: ref ? { configuration: ref.configuration, version: ref.version } : null, updatedAt: BlzDatetimes.now() } }
        );
    }
};
