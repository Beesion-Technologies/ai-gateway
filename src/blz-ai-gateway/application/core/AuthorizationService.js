// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ShortCache = require('../helper/ShortCache.js');

/** What a permission can grant: each one a list of names or '*' patterns (`connections`: whole MCP connections). */
const GRANT_KINDS = Object.freeze(['tools', 'skills', 'resources', 'prompts', 'methods', 'models', 'connections']);
/** Kinds that belong to an MCP connection: granting the connection grants them. */
const CONNECTION_KINDS = Object.freeze(['tools', 'resources', 'prompts']);

const emptyGrants = () => Object.fromEntries(GRANT_KINDS.map(kind => [kind, new Set()]));

/** Adds the grants of `source` (Sets or lists; a missing kind adds nothing) to `target`. */
function addGrants(target, source) {
  for (const kind of GRANT_KINDS) for (const name of source[kind] ?? []) target[kind].add(name);
  return target;
}

/**
 * AuthorizationService — role and permission-based access control.
 *
 * Model:
 *   Permission — grants sets of tools, skills, resources, prompts, methods, models and
 *                whole MCP connections (GRANT_KINDS).
 *                Can extend other permissions (union semantics).
 *   Role       — holds a list of permissions and can extend other roles.
 *                Can declare requiresApproval entries: when a matching
 *                tool or skill is invoked, an approval gate is triggered.
 *
 * Resolution is recursive and cycle-safe:
 *   isToolAllowed   → resolves roles → permissions → tools   (wildcard-aware)
 *   isSkillAllowed  → resolves roles → permissions → skills  (wildcard-aware)
 *   isMethodAllowed → resolves roles → permissions → methods (wildcard-aware)
 *   resolveGrants   → returns { tools, skills, resources, prompts, methods, models, connections } Sets
 *
 * Wildcard patterns are supported in tools, skills, and methods using glob-style '*':
 *   'debtorManagement__*'            — any tool in the debtorManagement namespace
 *   'debtorManagement__*FinancialAid' — suffix match
 *   'mcp.*'                          — any mcp.* dispatcher method
 *
 * roles is an array of role names; the check passes if ANY role grants access.
 * An empty roles array ([]) is deny by default.
 * There is no bypass role — unknown or missing roles are simply skipped (deny).
 *
 * Storage is delegated to AuthorizationRepository (MongoDB).
 * load() is additive — safe to call multiple times with partial configs.
 *
 * Method sections (in order):
 *   1. Constructor & persistence setup
 *   2. Loader
 *   3. Permissions — CRUD
 *   4. Roles       — CRUD
 *   5. Permission engine  — isToolAllowed, isSkillAllowed, isMethodAllowed, requiresApproval, resolveGrants
 *   6. Role capability listing — listToolsForRole, listSkillsForRole, listResourcesForRole, listPromptsForRole, listMethodsForRole
 *   7. Resolution helpers (private)
 *   8. Pattern matching helpers (private)
 *   9. Array helpers (private)
 *  10. Repository delegates (private)
 */
module.exports = class AuthorizationService {

  // ─── 1. Constructor & persistence setup ───────────────────────────────────

  /**
   * @param {object} authorizationRepository - Persists and queries roles and permissions.
   * @param {{ cacheMs?: number }} [opts] - How long the grants of some roles are kept: a change made in
   *   another process applies here that much later; one made here, at once.
   */
  constructor(authorizationRepository, { cacheMs = 0 } = {}) {
    this._authorizationRepository = authorizationRepository;
    this._grants = new ShortCache({ ttlMs: cacheMs });
    this._regexps = new Map(); // pattern with '*' → RegExp
  }

  /**
   * Enables persistent storage via MongoDB.
   *
   * @param {object} opts
   * @param {object} opts.mongoDbConnection - Active MongoDB connection instance.
   */
  setPersistConnections({ mongoDbConnection }) {
    this._authorizationRepository.Connection = mongoDbConnection;
  }

  // ─── 2. Loader ────────────────────────────────────────────────────────────

  /**
   * Loads permissions and roles into the repository.
   * Always additive — existing entries are merged, new ones are created.
   * Arrays use union semantics (no duplicates, no removal of existing values).
   * Safe to call multiple times, e.g. once per service config file.
   *
   * @param {object} config
   * @param {Array}  [config.permissions=[]] - Permission definitions to load.
   * @param {Array}  [config.roles=[]]       - Role definitions to load.
   * @returns {Promise<this>}
   */
  async load({ permissions = [], roles = [] }, metadata = {}) {
    for (const permission of permissions) {
      const existing = await this._getPermission(permission.name);
      const merged = existing
        ? { ...existing, extends: permission.extends ?? existing.extends }
        : { name: permission.name, extends: permission.extends ?? [] };
      for (const kind of GRANT_KINDS) merged[kind] = this._mergeStringArrays(existing?.[kind], permission[kind]);
      await this._savePermission(merged);
    }

    for (const role of roles) {
      const existing = await this._getRole(role.name);
      const merged = existing
        ? {
          ...existing,
          extends:          role.extends ?? existing.extends,
          permissions:      this._mergeStringArrays(existing.permissions, role.permissions),
          requiresApproval: role.requiresApproval ?? existing.requiresApproval ?? [],
        }
        : {
          name:             role.name,
          extends:          role.extends          ?? [],
          permissions:      role.permissions       ?? [],
          requiresApproval: role.requiresApproval  ?? [],
        };
      await this._saveRole(merged);
    }

    return this;
  }

  // ─── 3. Permissions — CRUD ────────────────────────────────────────────────

  /**
   * Creates a new permission.
   *
   * @param {string}   name
   * @param {object}   [opts]
   * @param {string[]} [opts.extends=[]] - Permission names this permission inherits from.
   * @param {string[]} [opts.tools=[]]   - Tool names granted by this permission.
   * @param {string[]} [opts.skills=[]]  - Skill names granted by this permission.
   *   Likewise `resources` (URIs), `prompts`, `methods`, `models` and `connections`.
   * @returns {Promise<object>} Created permission document.
   * @throws {Error} If a permission with the same name already exists.
   */
  async createPermission(name, { extends: extendsArr, ...grants } = {}, metadata = {}) {
    const existing = await this._getPermission(name);
    if (existing) throw new Error(`Permission "${name}" already exists`);
    const perm = { name, extends: extendsArr ?? [] };
    for (const kind of GRANT_KINDS) perm[kind] = grants[kind] ?? [];
    await this._savePermission(perm);
    return perm;
  }

  /**
   * Returns a permission by name.
   *
   * @param {string} name - Permission name.
   * @returns {Promise<object|null>} Permission document, or null if not found.
   */
  async getPermission(name, metadata = {}) {
    return this._authorizationRepository.getPermission(name, metadata);
  }

  /**
   * Returns all registered permissions.
   *
   * @returns {Promise<object[]>}
   */
  async listPermissions(metadata = {}) {
    return this._authorizationRepository.listPermissions(metadata);
  }

  /**
   * Offset-based search over permissions for admin/UI use.
   *
   * @param {object}   [filter]
   * @param {string}   [filter.name]        - Partial, case-insensitive match on permission name.
   * @param {string}   [filter.tool]        - Partial match on a tool name granted by the permission.
   * @param {string}   [filter.skill]       - Partial match on a skill name granted by the permission.
   * @param {number}   [filter.limit=20]    - Maximum number of results to return.
   * @param {number}   [filter.offset=0]    - Number of results to skip.
   * @returns {Promise<{ items: object[], total: number, limit: number, offset: number }>}
   */
  async searchPermissions(filter, metadata = {}) {
    return this._authorizationRepository.searchPermissions(filter, metadata);
  }

  /**
   * Updates an existing permission. By default the lists sent are ADDED to the stored ones;
   * with `replace: true` each list sent takes the place of the stored one, which is the only
   * way to take a grant out. A list left out is kept in both modes.
   *
   * @param {object}   permission           - Permission definition with updated values. Must include `name`.
   * @param {string[]} [permission.extends] - Additional permission names to inherit from.
   * @param {string[]} [permission.tools]   - Additional tool names to grant. Supports wildcard patterns.
   * @param {string[]} [permission.skills]  - Additional skill names to grant. Supports wildcard patterns.
   * @param {string[]} [permission.methods] - Additional dispatcher method names to grant. Supports wildcard patterns.
   *   Likewise `resources`, `prompts`, `models` and `connections`.
   * @param {boolean}  [permission.replace=false] - Replace the lists sent instead of adding to them.
   * @returns {Promise<object>} Updated permission document.
   * @throws {Error} If the permission is not found.
   */
  async updatePermission(permission, metadata = {}) {
    const existing = await this._getPermission(permission.name);
    if (!existing) throw new Error(`Permission "${permission.name}" not found`);
    const merged = { ...existing };
    for (const key of ['extends', ...GRANT_KINDS]) merged[key] = this._updatedList(existing[key], permission[key], permission.replace);
    await this._savePermission(merged);
    return merged;
  }

  /**
   * Takes tools that no longer exist out of every permission that grants them by their exact name.
   * Wildcard entries ('billing__*') stay: they are a rule, not a reference to a tool.
   *
   * @param {string[]} toolNames
   * @returns {Promise<Array<{ permission: string, tools: string[] }>>} What was taken out of each permission.
   */
  async revokeTools(toolNames = [], metadata = {}) {
    const gone = new Set(toolNames);
    if (!gone.size) return [];
    const revoked = [];
    let cursor;
    do {
      const { records = [], nextCursor } = await this._authorizationRepository.listPermissions({ cursor });
      for (const permission of records) {
        const tools = (permission.tools ?? []).filter(t => gone.has(t));
        if (!tools.length) continue;
        await this._savePermission({ ...permission, tools: permission.tools.filter(t => !gone.has(t)) });
        revoked.push({ permission: permission.name, tools });
      }
      cursor = nextCursor;
    } while (cursor);
    return revoked;
  }

  /**
   * Deletes a permission by name.
   *
   * @param {string} name - Permission name to delete.
   * @returns {Promise<void>}
   */
  async deletePermission(name, metadata = {}) {
    return this._write(() => this._authorizationRepository.deletePermission(name, metadata));
  }

  // ─── 4. Roles — CRUD ──────────────────────────────────────────────────────

  /**
   * Creates a new role.
   *
   * @param {string}   name
   * @param {object}   [opts]
   * @param {string[]} [opts.extends=[]]     - Role names this role inherits from.
   * @param {string[]} [opts.permissions=[]] - Permission names directly granted to this role.
   * @returns {Promise<object>} Created role document.
   * @throws {Error} If a role with the same name already exists.
   */
  async createRole(name, { extends: extendsArr = [], permissions = [] } = {}, metadata = {}) {
    const existing = await this._getRole(name);
    if (existing) throw new Error(`Role "${name}" already exists`);
    const role = { name, extends: extendsArr, permissions };
    await this._saveRole(role);
    return role;
  }

  /**
   * Returns a role by name.
   *
   * @param {string} name - Role name.
   * @returns {Promise<object|null>} Role document, or null if not found.
   */
  async getRole(name, metadata = {}) {
    return this._authorizationRepository.getRole(name, metadata);
  }

  /**
   * Returns all registered roles.
   *
   * @returns {Promise<object[]>}
   */
  async listRoles(metadata = {}) {
    return this._authorizationRepository.listRoles(metadata);
  }

  /**
   * Offset-based search over roles for admin/UI use.
   *
   * @param {object}   [filter]
   * @param {string}   [filter.name]        - Partial, case-insensitive match on role name.
   * @param {string}   [filter.permission]  - Partial match on a permission name granted by the role.
   * @param {number}   [filter.limit=20]    - Maximum number of results to return.
   * @param {number}   [filter.offset=0]    - Number of results to skip.
   * @returns {Promise<{ items: object[], total: number, limit: number, offset: number }>}
   */
  async searchRoles(filter, metadata = {}) {
    return this._authorizationRepository.searchRoles(filter, metadata);
  }

  /**
   * Updates an existing role by merging incoming values with union semantics.
   * `extends` and `permissions` are merged, or replaced with `replace: true` (the only way to
   * take one out); `requiresApproval` is replaced entirely.
   *
   * @param {object}   role                        - Role definition with updated values. Must include `name`.
   * @param {string[]} [role.extends]              - Additional role names to inherit from.
   * @param {string[]} [role.permissions]          - Additional permission names to grant.
   * @param {Array}    [role.requiresApproval]     - Full replacement for the approval gate config.
   * @returns {Promise<object>} Updated role document.
   * @throws {Error} If the role is not found.
   */
  async updateRole(role, metadata = {}) {
    const existing = await this._getRole(role.name);
    if (!existing) throw new Error(`Role "${role.name}" not found`);
    const merged = {
      ...existing,
      extends:          this._updatedList(existing.extends, role.extends, role.replace),
      permissions:      this._updatedList(existing.permissions, role.permissions, role.replace),
      requiresApproval: role.requiresApproval ?? existing.requiresApproval ?? [],
    };
    await this._saveRole(merged);
    return merged;
  }

  /**
   * Deletes a role by name.
   *
   * @param {string} name - Role name to delete.
   * @returns {Promise<void>}
   */
  async deleteRole(name, metadata = {}) {
    return this._write(() => this._authorizationRepository.deleteRole(name, metadata));
  }

  // ─── 5. Permission engine ─────────────────────────────────────────────────

  /**
   * Returns true if a tool is allowed for any of the given roles.
   * Deny by default — only tools explicitly listed in resolved permissions are allowed.
   * Supports wildcard patterns in stored permission entries (e.g. 'billing__*').
   *
   * @param {string}            toolName - Tool name. e.g. 'billing__getInvoice'
   * @param {string|string[]}   roles    - Role name(s). Unknown or empty roles are denied.
   * @returns {Promise<boolean>}
   */
  async isToolAllowed(toolName, roles, metadata = {}) {
    return Boolean(await this._grantedBy('tools', toolName, await this.resolveGrants(roles)));
  }

  /**
   * How to know the MCP connection of a tool, resource (by URI) or prompt, so that granting a connection
   * grants everything in it. Set with the access policy of McpGateway; without it, connections grant nothing.
   *
   * @param {(kind: string, name: string) => Promise<string|null>} lookup
   */
  setConnectionLookup(lookup) {
    this._connectionLookup = lookup;
  }

  /** Whether a resource (by URI) or a prompt is granted to any of the roles, by itself or with its connection. */
  async isGranted(kind, name, roles) {
    return Boolean(await this._grantedBy(kind, name, await this.resolveGrants(roles)));
  }

  /** @private The grant that covers a name: { grant, reason: 'name'|'pattern'|'connection' }, or null. */
  async _grantedBy(kind, name, grants) {
    if (grants[kind].has(name)) return { grant: name, reason: 'name' };
    const cover = (value, patterns) => [...patterns].sort().find(p => this._matchesPattern(value, p));
    const pattern = cover(name, grants[kind]);
    if (pattern) return { grant: pattern, reason: 'pattern' };
    if (!CONNECTION_KINDS.includes(kind) || !grants.connections.size || !this._connectionLookup) return null;
    const connection = await this._connectionLookup(kind, name);
    const grant = connection && cover(connection, grants.connections);
    return grant ? { grant, reason: 'connection' } : null;
  }

  /**
   * Model RBAC: true if a model is allowed for any of the roles — deny by default,
   * like tools, but ONLY once some permission grants models (see hasModelPermissions): a
   * deployment that never configured model permissions keeps every model open.
   * Patterns as for tools ('claude-*').
   * `strict` (AccessPolicy.isStrict): always deny by default.
   */
  async isModelAllowed(model, roles, metadata = {}, { strict = false } = {}) {
    if (!strict && !(await this.hasModelPermissions())) return true;
    return this._matchesAny(model, (await this.resolveGrants(roles)).models);
  }

  /** Whether any permission grants models (cached 30 s; reset when a permission is saved here). */
  async hasModelPermissions() {
    const now = Date.now();
    if (this._modelPermsCache && this._modelPermsCache.expires > now) return this._modelPermsCache.value;
    let value;
    try {
      value = await this._anyPermissionGrantsModels();
    } catch (err) {
      // The authorization store is unreachable. Known to have model permissions → keep enforcing
      // (the role lookup that follows fails closed). Never known → model RBAC can't have been
      // configured through it: don't turn every LLM call into an error, and say so.
      value = this._modelPermsKnown ?? false;
      if (!this._modelPermsWarnedAt || now - this._modelPermsWarnedAt > 60000) {
        this._modelPermsWarnedAt = now;
        require('../helper/Log.js').get('AuthorizationService').warn(`model permissions could not be read (${err.message}) — ${value ? 'still enforcing the last known ones' : 'model RBAC not applied until the store answers'}`);
      }
      this._modelPermsCache = { value, expires: now + 5000 };
      return value;
    }
    this._modelPermsKnown = value;
    this._modelPermsCache = { value, expires: now + 30000 };
    return value;
  }

  /** Pages through the permissions (repository list: an array, or { records, nextCursor }); stops at the first one granting models. */
  async _anyPermissionGrantsModels() {
    // A repository that can't list permissions (custom implementations) has no model RBAC.
    if (typeof this._authorizationRepository.listPermissions !== 'function') return false;
    const grants = (p) => Array.isArray(p?.models) && p.models.length > 0;
    let cursor = null;
    for (let page = 0; page < 1000; page++) {
      const result = await this._authorizationRepository.listPermissions(cursor ? { cursor } : undefined);
      const records = Array.isArray(result) ? result : (result?.records ?? []);
      if (records.some(grants)) return true;
      cursor = Array.isArray(result) ? null : result?.nextCursor ?? null;
      if (!cursor) return false;
    }
    return false;
  }

  /**
   * Returns true if a skill is allowed for any of the given roles.
   * Deny by default — only skills explicitly listed in resolved permissions are allowed.
   * Supports wildcard patterns in stored permission entries.
   *
   * @param {string}            skillName - Skill name. e.g. 'billing__invoice_read'
   * @param {string|string[]}   roles     - Role name(s). Unknown or empty roles are denied.
   * @returns {Promise<boolean>}
   */
  async isSkillAllowed(skillName, roles, metadata = {}) {
    return this._matchesAny(skillName, (await this.resolveGrants(roles)).skills);
  }

  /**
   * Returns true if a dispatcher method is allowed for any of the given roles.
   * Deny by default — only methods explicitly listed in resolved permissions are allowed.
   * Supports wildcard patterns in stored permission entries (e.g. 'mcp.*').
   *
   * @param {string}            methodName - Dispatcher method name. e.g. 'mcp.listTools'
   * @param {string|string[]}   roles      - Role name(s). Unknown or empty roles are denied.
   * @returns {Promise<boolean>}
   */
  async isMethodAllowed(methodName, roles, metadata = {}) {
    return this._matchesAny(methodName, (await this.resolveGrants(roles)).methods);
  }

  /**
   * Returns the approval requirement for a tool or skill under any of the given roles.
   * Resolves through the full role extends chain — if any ancestor role declares
   * a requiresApproval entry whose permission contains the tool/skill, returns that config.
   * Returns the first match found across all provided roles.
   *
   * @param {string}            toolOrSkill - Tool or skill name to check.
   * @param {string|string[]}   roles       - Role name(s). Unknown or empty roles return null.
   * @returns {Promise<{ approvedBy: string, reason: string } | null>}
   *   Approval config if a gate applies, or null if no approval is required.
   */
  async requiresApproval(toolOrSkill, roles, metadata = {}) {
    const roleList = this._normalizeRoles(roles);
    for (const role of roleList) {
      const roleDef = await this._getRole(role);
      if (!roleDef) continue;
      const result = await this._resolveApprovalRequirement(toolOrSkill, roleDef, new Set());
      if (result) return result;
    }
    return null;
  }

  /**
   * Returns all grants for all given roles, resolved recursively through extends chains.
   * Useful for building a capability summary per session or for pre-filtering
   * tool lists before sending them to the LLM.
   *
   * @param {string|string[]} roles - Role name(s). Unknown or empty roles return empty Sets.
   * @returns {Promise<{ tools: Set<string>, skills: Set<string>, resources: Set<string>, prompts: Set<string>, methods: Set<string>, models: Set<string>, connections: Set<string> }>}
   */
  async resolveGrants(roles, metadata = {}) {
    const asked = [...new Set(this._normalizeRoles(roles))].sort();
    if (!asked.length) return emptyGrants();
    return this._grants.get(JSON.stringify(asked), async () => {
      const all = emptyGrants();
      for (const { grants } of await this.explainGrants(asked)) addGrants(all, grants);
      return all;
    });
  }

  /**
   * Where the grants of some roles come from: one entry per role asked for and permission it reaches,
   * through the `extends` of roles and permissions. Read level by level, not one document at a time.
   *
   * @param {string|string[]} roles
   * @returns {Promise<Array<{ role: string, permission: string, path: string[], grants: object }>>}
   *   `path`: from the role to the permission, e.g. ['agent', 'viewer', 'bills-read'].
   */
  async explainGrants(roles) {
    const asked = [...new Set(this._normalizeRoles(roles))];
    const roleDefs = await this._loadWithExtends(asked, names => this._getRoles(names));
    const permissionNames = [...roleDefs.values()].flatMap(r => r.permissions ?? []);
    const permissionDefs = await this._loadWithExtends(permissionNames, names => this._getPermissions(names));

    const found = [];
    const walk = (defs, name, path, seen, visit) => {
      const def = defs.get(name);
      if (!def || seen.has(name)) return;
      seen.add(name);
      visit(def, [...path, name]);
      for (const extended of def.extends ?? []) walk(defs, extended, [...path, name], seen, visit);
    };
    for (const role of asked) {
      const seen = new Set();
      walk(roleDefs, role, [], new Set(), (roleDef, rolePath) => {
        for (const name of roleDef.permissions ?? []) {
          walk(permissionDefs, name, rolePath, seen, (grants, path) => found.push({ role, permission: grants.name, path, grants }));
        }
      });
    }
    return found;
  }

  /** @private Documents by name with everything they extend, one read per level. */
  async _loadWithExtends(names, read) {
    const defs = new Map();
    const asked = new Set();
    for (let pending = [...new Set(names)]; pending.length;) {
      pending.forEach(n => asked.add(n));
      const docs = await read(pending);
      docs.forEach(d => defs.set(d.name, d));
      pending = [...new Set(docs.flatMap(d => d.extends ?? []))].filter(n => !asked.has(n));
    }
    return defs;
  }

  /** Whether a name is covered by one of resolveGrants()' sets (wildcards included). */
  matchesGrant(name, patterns) {
    return this._matchesAny(name, patterns);
  }

  // ─── 6. Role capability listing ───────────────────────────────────────────

  /**
   * Returns all tool names granted by a role, resolved recursively through
   * role extends and permission extends chains. Includes wildcard patterns as-is.
   *
   * @param {string|string[]} roles - Role name(s).
   * @returns {Promise<string[]>} Sorted array of tool names/patterns.
   */
  async listToolsForRole(roles, metadata = {}) {
    const { tools } = await this.resolveGrants(roles);
    return [...tools].sort();
  }

  /**
   * Returns all skill names granted by a role, resolved recursively through
   * role extends and permission extends chains. Includes wildcard patterns as-is.
   *
   * @param {string|string[]} roles - Role name(s).
   * @returns {Promise<string[]>} Sorted array of skill names/patterns.
   */
  async listSkillsForRole(roles, metadata = {}) {
    const { skills } = await this.resolveGrants(roles);
    return [...skills].sort();
  }

  /**
   * Returns all resource names granted by a role, resolved recursively.
   * Resources are declared in permission config under the `resources` key.
   *
   * @param {string|string[]} roles - Role name(s).
   * @returns {Promise<string[]>} Sorted array of resource names/URIs.
   */
  async listResourcesForRole(roles, metadata = {}) {
    const { resources } = await this.resolveGrants(roles);
    return [...resources].sort();
  }

  /**
   * Returns all prompt names granted by a role, resolved recursively.
   * Prompts are declared in permission config under the `prompts` key.
   *
   * @param {string|string[]} roles - Role name(s).
   * @returns {Promise<string[]>} Sorted array of prompt names.
   */
  async listPromptsForRole(roles, metadata = {}) {
    const { prompts } = await this.resolveGrants(roles);
    return [...prompts].sort();
  }

  /**
   * Returns all dispatcher method names granted by a role, resolved recursively.
   * Methods are declared in permission config under the `methods` key.
   * Includes wildcard patterns as-is (e.g. 'mcp.*').
   *
   * @param {string|string[]} roles - Role name(s).
   * @returns {Promise<string[]>} Sorted array of method names/patterns.
   */
  async listMethodsForRole(roles, metadata = {}) {
    const { methods } = await this.resolveGrants(roles);
    return [...methods].sort();
  }

  /**
   * Everything the roles grant, resolved recursively, wildcard patterns as they are.
   *
   * @param {string|string[]} roles - Role name(s).
   * @returns {Promise<{ tools: string[], skills: string[], resources: string[], prompts: string[], methods: string[], models: string[], connections: string[] }>} Sorted lists.
   */
  async listGrantsForRole(roles, metadata = {}) {
    const grants = await this.resolveGrants(roles);
    return Object.fromEntries(GRANT_KINDS.map(kind => [kind, [...grants[kind]].sort()]));
  }

  /**
   * Whether a role — not the caller's — covers a name, and through which grant.
   *
   * @param {string} roleName
   * @param {string} kind - tools, skills, resources, prompts, methods, models or connections.
   * @param {string} name
   * @returns {Promise<{ role: string, kind: string, name: string, allowed: boolean, grantedBy: string|null, reason: 'name'|'pattern'|'connection'|'not-enforced'|'no-match'|'no-grants' }>}
   */
  async checkGrant(roleName, kind, name) {
    const bad = (message, code, httpStatus = 400) => Object.assign(new Error(message), { httpStatus, code });
    if (!GRANT_KINDS.includes(kind)) throw bad(`kind must be one of: ${GRANT_KINDS.join(', ')}`, 'INVALID_GRANT_KIND');
    if (typeof name !== 'string' || !name) throw bad('name is required', 'INVALID_GRANT_NAME');
    if (!(await this._getRole(roleName))) throw bad(`Role "${roleName}" not found`, 'ROLE_NOT_FOUND', 404);
    const result = (allowed, grantedBy, reason) => ({ role: roleName, kind, name, allowed, grantedBy, reason });
    const all = await this.resolveGrants(roleName);
    const grants = all[kind];
    const granted = await this._grantedBy(kind, name, all);
    if (granted) return result(true, granted.grant, granted.reason);
    if (kind === 'models' && !(await this.hasModelPermissions())) return result(true, null, 'not-enforced');
    return result(false, null, grants.size ? 'no-match' : 'no-grants');
  }

  // ─── 7. Resolution helpers (private) ──────────────────────────────────────

  /**
   * Recursively resolves all grants for a permission, following extends chains.
   * Visits extended permissions first, then adds own tools/skills/resources/prompts.
   * Cycle-safe via visitedPerms Set.
   *
   * @param {object} perm         - Permission document.
   * @param {Set}    visitedPerms - Accumulator tracking already-visited permission names.
   * @returns {Promise<{ tools: Set, skills: Set, resources: Set, prompts: Set }>}
   */
  async _resolvePermissionGrants(perm, visitedPerms) {
    const all = emptyGrants();
    if (visitedPerms.has(perm.name)) return all;
    visitedPerms.add(perm.name);

    for (const extendedPermName of perm.extends || []) {
      const extendedPerm = await this._getPermission(extendedPermName);
      if (extendedPerm) addGrants(all, await this._resolvePermissionGrants(extendedPerm, visitedPerms));
    }
    return addGrants(all, perm);
  }

  /**
   * Recursively checks if a tool or skill requires approval, following the role
   * extends chain. For each role, iterates its requiresApproval entries and resolves
   * the grants of each referenced permission to see if it contains the tool/skill.
   * Cycle-safe via visitedRoles Set.
   *
   * @param {string} toolOrSkill  - Tool or skill name to check.
   * @param {object} roleDef      - Role document to start from.
   * @param {Set}    visitedRoles - Accumulator tracking already-visited role names.
   * @returns {Promise<{ approvedBy: string, reason: string } | null>}
   */
  async _resolveApprovalRequirement(toolOrSkill, roleDef, visitedRoles) {
    if (visitedRoles.has(roleDef.name)) return null;
    visitedRoles.add(roleDef.name);

    for (const entry of roleDef.requiresApproval || []) {
      const perm = await this._getPermission(entry.permission);
      if (!perm) continue;
      const grants = await this._resolvePermissionGrants(perm, new Set());
      if (grants.tools.has(toolOrSkill) || grants.skills.has(toolOrSkill)) {
        return { approvedBy: entry.approvedBy, reason: entry.reason };
      }
    }

    for (const extendedRoleName of roleDef.extends || []) {
      const extendedRole = await this._getRole(extendedRoleName);
      if (extendedRole) {
        const result = await this._resolveApprovalRequirement(toolOrSkill, extendedRole, visitedRoles);
        if (result) return result;
      }
    }

    return null;
  }

  // ─── 8. Pattern matching helpers (private) ────────────────────────────────

  /**
   * Returns true if `value` matches any pattern in the given Set.
   * Patterns may be exact strings or glob-style wildcards using '*'.
   * Examples: 'mcp.*', 'debtorManagement__*', 'debtorManagement__*FinancialAid'
   *
   * @param {string}      value    - The concrete name to test (e.g. 'mcp.listTools').
   * @param {Set<string>} patterns - Set of exact names or wildcard patterns to match against.
   * @returns {boolean}
   */
  _matchesAny(value, patterns) {
    if (patterns.has?.(value) || patterns.has?.('*')) return true;
    for (const pattern of patterns) {
      if (this._matchesPattern(value, pattern)) return true;
    }
    return false;
  }

  /**
   * Tests a single value against a pattern that may contain '*' wildcards.
   * '*' matches any sequence of characters (including none), equivalent to '.*' in regex.
   * A plain pattern with no '*' is an exact equality check.
   *
   * @param {string} value   - The concrete string to test.
   * @param {string} pattern - Pattern, possibly containing one or more '*'.
   * @returns {boolean}
   */
  _matchesPattern(value, pattern) {
    if (pattern === '*') return true;
    if (!pattern.includes('*')) return value === pattern;
    let regexp = this._regexps.get(pattern);
    if (!regexp) {
      // Escape regex special chars except '*', then replace '*' with '.*'
      const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*');
      regexp = new RegExp(`^${escaped}$`);
      if (this._regexps.size >= 10000) this._regexps.clear();
      this._regexps.set(pattern, regexp);
    }
    return regexp.test(value);
  }

  /**
   * Normalises the `roles` argument accepted by is*Allowed / requiresApproval / resolveGrants.
   * Accepts a single role string or an array; always returns a plain string array.
   *
   * @param {string|string[]} roles
   * @returns {string[]}
   */
  _normalizeRoles(roles) {
    if (!roles) return [];
    return Array.isArray(roles) ? roles : [roles];
  }

  // ─── 9. Array helpers (private) ───────────────────────────────────────────

  /** A list after an update: added to the stored one, or in its place with `replace` (left out = kept). */
  _updatedList(existing, incoming, replace) {
    if (replace !== true) return this._mergeStringArrays(existing, incoming);
    if (incoming === undefined || incoming === null) return existing ?? [];
    if (!Array.isArray(incoming) || incoming.some(v => typeof v !== 'string' || !v.trim())) {
      throw Object.assign(new Error('with replace, every list must be a list of names'), { httpStatus: 400, code: 'INVALID_GRANTS' });
    }
    return [...new Set(incoming.map(v => v.trim()))];
  }

  /**
   * Merges two string arrays using union semantics.
   * The result contains all unique values from both arrays, preserving order
   * (existing values first, then new incoming values).
   *
   * @param {string[]} [existing=[]] - Current array.
   * @param {string[]} [incoming=[]] - New values to merge in.
   * @returns {string[]} Merged array without duplicates.
   */
  _mergeStringArrays(existing = [], incoming = []) {
    return [...new Set([...existing, ...incoming])];
  }

  // ─── 10. Repository delegates (private) ────────────────────────────────────

  async _getRoles(names) {
    if (this._authorizationRepository.getRoles) return this._authorizationRepository.getRoles(names);
    return (await Promise.all(names.map(n => this._getRole(n)))).filter(Boolean);
  }
  async _getPermissions(names) {
    if (this._authorizationRepository.getPermissions) return this._authorizationRepository.getPermissions(names);
    return (await Promise.all(names.map(n => this._getPermission(n)))).filter(Boolean);
  }
  async _getPermission(name)  { return this._authorizationRepository.getPermission(name); }
  async _getRole(name)        { return this._authorizationRepository.getRole(name); }
  async _savePermission(perm) { return this._write(() => this._authorizationRepository.savePermission(perm)); }
  async _saveRole(role)       { return this._write(() => this._authorizationRepository.saveRole(role)); }
  /** A write: what was known is forgotten when it ends, whether it worked or not. */
  async _write(write) {
    try { return await write(); } finally { this._modelPermsCache = null; this._grants.clear(); }
  }
};