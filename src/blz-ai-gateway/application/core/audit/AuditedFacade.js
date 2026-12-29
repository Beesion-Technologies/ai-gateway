// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * AuditedFacade — wraps the administrative write methods of an AiGateway instance so each
 * call leaves an AuditEvent. The audited set is computed from the facade itself:
 * every method whose name says it writes (WRITE_VERBS), minus RUNTIME_EXCLUDED — runtime
 * traffic, not administration (conversations, exchanges, LLM calls…). A new write method
 * is therefore audited by default; a test keeps the exclusion list honest.
 *
 * Conventions of the facade relied on: metadata is the last argument (an object with
 * `origin`, or the default {}); the resource id is the first string argument.
 */
const WRITE_VERBS = /^[a-z0-9]+(?:[A-Z][a-z0-9]*)*?(Create|Update|Remove|Delete|Set|Add|Save|Load|Generate|Revoke|Rotate|Register|Unregister|Clear|Publish|Retire|Approve|Reject|Reset|Refresh|Erase|Assign|Unassign|Rename|Import|Enable|Disable|Rollback)/;

/** Runtime data written while serving traffic — not administrative changes. */
const RUNTIME_EXCLUDED = new Set([
    'a2aCreateConversation', 'a2aInsertExchange', 'a2aUpdateExchange', 'a2aRemoveExchange', 'a2aSaveExchangeTrace', 'a2aRemoveExchangeTrace',
    'a2aRemoveConversation', 'a2aRegisterHandler', 'llmRegisterAdapter', 'mcpSaveTool', 'mcpSaveResource', 'mcpSavePrompt',
    'llmGenerateImage', 'batchCreate', 'batchFileDelete',
]);

/** Positional plaintext secrets per method (never stored, even redacted by key). */
const SECRET_ARGS = {
    tenantSetLlm: [2],
    tenantAddLlmKey: [2],
    accountAddUser: [2],
};

/** Arguments recorded in another form: an erased user is recorded by their alias, never their name. */
const ARG_TRANSFORMS = {
    privacyEraseUser: (args, facade) => [facade.privacy?.alias ? facade.privacy.alias(args[0]) : '[REDACTED]', ...args.slice(1)],
};

const RESOURCE_PREFIXES = [
    ['securityDataProtection', 'secureData'], ['secureData', 'secureData'], ['toolTransformation', 'toolTransformation'], ['runtimeConfig', 'runtimeConfig'], ['tenant', 'tenant'], ['account', 'account'],
    ['me', 'account'], ['prompts', 'prompt'], ['llm', 'llm'], ['finops', 'finopsLimit'], ['mcp', 'mcpConnection'], ['a2a', 'a2a'], ['privacy', 'user'], ['guardrails', 'guardrails'],
];

/**
 * How to read the state a method changes, to record it before and after (the console's diff
 * view). Read with the caller's own metadata (what it can't read isn't recorded) and redacted
 * like the parameters; a read that fails just leaves the snapshot null.
 */
const tenantOf = (f, a, md) => f.tenantGet(a[0], md);
const SNAPSHOTS = {
    runtimeConfigSet: (f, a, md) => f.runtimeConfigGet(a[0], md).then(r => ({ source: r.source, version: r.version, value: r.value })),
    runtimeConfigDelete: (f, a, md) => SNAPSHOTS.runtimeConfigSet(f, a, md),
    runtimeConfigRollback: (f, a, md) => SNAPSHOTS.runtimeConfigSet(f, a, md),
    llmSetPrice: (f, a, md) => f.llmGetPrice(a[0], a[1], md),
    llmSaveModel: (f, a, md) => f.llmListModels(a[0], md).then(list => (list ?? []).find(m => m.id === a[1]) ?? null),
    llmDeleteModel: (f, a, md) => SNAPSHOTS.llmSaveModel(f, a, md),
    finopsSaveLimit: (f, a, md) => f.finopsGetLimit(a[0], md),
    finopsDeleteLimit: (f, a, md) => f.finopsGetLimit(a[0], md),
    mcpUpdateConnection: (f, a, md) => f.mcpGetConnection(a[0]?.name, md),
    mcpRemoveConnection: (f, a, md) => f.mcpGetConnection(a[0], md),
    mcpApproveConnection: (f, a, md) => f.mcpGetConnection(a[0], md),
    mcpRejectConnection: (f, a, md) => f.mcpGetConnection(a[0], md),
    // Where the erased user was: their Account and Tenant (null after: removed from it). Never the name.
    privacyEraseUser: (f, a) => (f._accountService ? f._accountService.getByUsername(a[0]) : Promise.resolve(null))
        .then(acc => (acc ? { accountId: acc.id ?? null, accountName: acc.name ?? null, tenantId: acc.tenantId ?? null } : null)),
    accountSetLlmLimits: (f, a, md) => f.accountGet(a[0], md).then(acc => acc?.llmLimits?.[a[1]] ?? null),
    accountClearLlmLimits: (f, a, md) => SNAPSHOTS.accountSetLlmLimits(f, a, md),
    ...Object.fromEntries(['tenantUpdate', 'tenantRemove', 'tenantSetLlm', 'tenantSetLlmEnabled', 'tenantRemoveLlm', 'tenantAddLlmKey', 'tenantSetLlmKeyEnabled',
        'tenantRemoveLlmKey', 'tenantSetLlmLimits', 'tenantClearLlmLimits', 'tenantSetLlmKeyRegion', 'tenantSetLlmKeyBaseUrl', 'tenantSetResidency', 'tenantClearResidency', 'tenantSetNetwork', 'tenantClearNetwork', 'tenantSetGuardrails',
        'tenantClearGuardrails', 'tenantSetDomains', 'tenantSetDataProtection', 'tenantClearDataProtection', 'tenantSetToolTransformation', 'tenantClearToolTransformation'].map(m => [m, tenantOf])),
};

async function snapshot(name, facade, args, metadata) {
    const read = SNAPSHOTS[name];
    if (!read) return undefined;
    try { return (await read(facade, args, metadata)) ?? null; } catch { return null; }
}

function resourceOf(method, args) {
    const type = RESOURCE_PREFIXES.find(([p]) => method.startsWith(p))?.[1] ?? 'gateway';
    const first = args.find(a => typeof a === 'string');
    const named = args.find(a => a && typeof a === 'object' && typeof a.name === 'string')?.name;
    return { type, id: first ?? named ?? null };
}

function isMetadata(v) {
    return v && typeof v === 'object' && !Array.isArray(v) && ('origin' in v || Object.keys(v).length === 0);
}

module.exports = {
    WRITE_VERBS,
    RUNTIME_EXCLUDED,

    /** Names of the audited methods of a facade instance. */
    auditedMethods(facade) {
        const names = new Set();
        for (let proto = Object.getPrototypeOf(facade); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
            for (const name of Object.getOwnPropertyNames(proto)) {
                if (name !== 'constructor' && !name.startsWith('_') && typeof proto[name] === 'function' && WRITE_VERBS.test(name) && !RUNTIME_EXCLUDED.has(name)) names.add(name);
            }
        }
        return [...names].sort();
    },

    /** Replaces each audited method on the instance with a wrapper that records the call. */
    install(facade, auditService) {
        const methods = module.exports.auditedMethods(facade);
        // The actor's Tenant (multi-tenant consoles filter the trail by it), cached a minute per user.
        const tenants = new Map();
        const actorTenant = async (metadata) => {
            const origin = metadata?.origin ?? {};
            if (origin.tenantId) return origin.tenantId;
            if (!origin.username || !facade._accountService) return null;
            const hit = tenants.get(origin.username);
            if (hit && hit.expires > Date.now()) return hit.tenantId;
            let tenantId = null;
            try { tenantId = (await facade._accountService.getByUsername(origin.username))?.tenantId ?? null; } catch { tenantId = null; }
            tenants.set(origin.username, { tenantId, expires: Date.now() + 60000 });
            return tenantId;
        };
        for (const name of methods) {
            const original = facade[name].bind(facade);
            facade[name] = async (...args) => {
                const metadata = isMetadata(args[args.length - 1]) ? args[args.length - 1] : {};
                const rawArgs = isMetadata(args[args.length - 1]) ? args.slice(0, -1) : args;
                const callArgs = ARG_TRANSFORMS[name] ? ARG_TRANSFORMS[name](rawArgs, facade) : rawArgs;
                auditService.assertAvailable();
                const before = await snapshot(name, facade, rawArgs, metadata);
                const base = { action: name, resource: resourceOf(name, callArgs), args: callArgs, secretArgs: SECRET_ARGS[name], metadata };
                try {
                    const result = await original(...args);
                    const after = await snapshot(name, facade, rawArgs, metadata);
                    auditService.record({ ...base, before, after, actorTenantId: await actorTenant(metadata) });
                    return result;
                } catch (error) {
                    auditService.record({ ...base, before, actorTenantId: await actorTenant(metadata), error });
                    throw error;
                }
            };
        }
        return methods;
    },
};
