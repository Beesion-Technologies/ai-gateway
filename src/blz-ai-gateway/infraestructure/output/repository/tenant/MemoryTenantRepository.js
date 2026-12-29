// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ITenantRepository = require('../../../../application/ports/persistence/ITenantRepository.js');

/**
 * MemoryTenantRepository — in-memory implementation of ITenantRepository.
 * Suitable for dev and unit tests.
 */
class MemoryTenantRepository extends ITenantRepository {

    constructor() {
        super();
        this._tenants = new Map();
        this._seq = 0;
    }

    set Connection(_) {}
    _id() { return `mem-tenant-${Date.now()}-${++this._seq}`; }

    async create(name, description = '') {
        const created = new Date().toISOString();
        const tenant = { id: this._id(), name, description: description ?? '', llms: {}, domains: [], dataProtection: null, toolTransformation: null, createdAt: created, updatedAt: created };
        this._tenants.set(tenant.id, tenant);
        return { ...tenant, llms: { ...tenant.llms }, domains: [...tenant.domains] };
    }

    async get(id) {
        const tenant = this._tenants.get(id);
        if (!tenant) throw new Error(`tenant with id ${id} not found`);
        return { ...tenant, llms: { ...tenant.llms }, domains: [...(tenant.domains ?? [])] };
    }

    async list() {
        return [...this._tenants.values()].map(t => ({ ...t, llms: { ...t.llms }, domains: [...(t.domains ?? [])] }));
    }

    async update(id, { name, description }) {
        const tenant = await this.get(id);
        Object.assign(tenant, { name, description: description ?? '', updatedAt: new Date().toISOString() });
        this._tenants.set(id, tenant);
        return this.get(id);
    }

    async remove(id) {
        await this.get(id);
        this._tenants.delete(id);
    }

    async setLlm(tenantId, adapterId, encryptedApiKey) {
        const tenant = await this.get(tenantId);
        tenant.llms[adapterId] = encryptedApiKey;
        tenant.updatedAt = new Date().toISOString();
        this._tenants.set(tenantId, tenant);
    }

    async getLlm(tenantId, adapterId) {
        const tenant = await this.get(tenantId);
        return tenant.llms?.[adapterId] ?? null;
    }

    async removeLlm(tenantId, adapterId) {
        const tenant = await this.get(tenantId);
        delete tenant.llms[adapterId];
        tenant.updatedAt = new Date().toISOString();
        this._tenants.set(tenantId, tenant);
    }

    async setDomains(tenantId, domains) {
        const tenant = await this.get(tenantId);
        tenant.domains = [...domains];
        tenant.updatedAt = new Date().toISOString();
        this._tenants.set(tenantId, tenant);
    }

    async setNetwork(tenantId, network) {
        const tenant = await this.get(tenantId);
        tenant.network = network ? { allowedCidrs: [...network.allowedCidrs] } : null;
        tenant.updatedAt = new Date().toISOString();
        this._tenants.set(tenantId, tenant);
    }

    async setResidency(tenantId, residency) {
        const tenant = await this.get(tenantId);
        tenant.residency = residency ? { regions: [...residency.regions] } : null;
        tenant.updatedAt = new Date().toISOString();
        this._tenants.set(tenantId, tenant);
    }

    async setGuardrails(tenantId, policy) {
        const tenant = await this.get(tenantId);
        tenant.guardrails = policy ?? null;
        tenant.updatedAt = new Date().toISOString();
        this._tenants.set(tenantId, tenant);
    }

    async setDataProtection(tenantId, ref) {
        const tenant = await this.get(tenantId);
        tenant.dataProtection = ref ? { configuration: ref.configuration, version: ref.version } : null;
        tenant.updatedAt = new Date().toISOString();
        this._tenants.set(tenantId, tenant);
    }

    async setToolTransformation(tenantId, ref) {
        const tenant = await this.get(tenantId);
        tenant.toolTransformation = ref ? { configuration: ref.configuration, version: ref.version } : null;
        tenant.updatedAt = new Date().toISOString();
        this._tenants.set(tenantId, tenant);
    }
}

module.exports = MemoryTenantRepository;
