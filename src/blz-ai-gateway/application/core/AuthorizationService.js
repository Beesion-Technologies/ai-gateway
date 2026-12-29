// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * AuthorizationService — role and permission-based access control.
 *
 * Model:
 *   Permission — grants sets of tools, skills, resources, and prompts.
 *                Can extend other permissions (union semantics).
 *   Role       — holds a list of permissions and can extend other roles.
 *                Can declare requiresApproval entries: when a matching
 *                tool or skill is invoked, an approval gate is triggered.
 *
 * Resolution is recursive and cycle-safe:
 *   isToolAllowed   → resolves roles → permissions → tools   (wildcard-aware)
 *   isSkillAllowed  → resolves roles → permissions → skills  (wildcard-aware)
 *   isMethodAllowed → resolves roles → permissions → methods (wildcard-aware)
 *   resolveGrants   → returns { tools, skills, resources, prompts, methods } Sets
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
   */
  constructor(authorizationRepository) {
    this._authorizationRepository = authorizationRepository;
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
        ? {
          ...existing,
          extends: permission.extends ?? existing.extends,
          tools:   this._mergeStringArrays(existing.tools,    permission.tools),
          skills:  this._mergeStringArrays(existing.skills,   permission.skills),
          methods: this._mergeStringArrays(existing.methods,  permission.methods),
          models:  this._mergeStringArrays(existing.models,   permission.models),
        }
        : {
          name:    permission.name,
          extends: permission.extends ?? [],
          tools:   permission.tools   ?? [],
          skills:  permission.skills  ?? [],
          methods: permission.methods ?? [],
          models:  permission.models  ?? [],
        };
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
   * @returns {Promise<object>} Created permission document.
   * @throws {Error} If a permission with the same name already exists.
   */
  async createPermission(name, { extends: extendsArr = [], tools = [], skills = [], methods = [], models = [] } = {}, metadata = {}) {
    const existing = await this._getPermission(name);
    if (existing) throw new Error(`Permission "${name}" already exists`);
    const perm = { name, extends: extendsArr, tools, skills, methods, models };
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
   * Updates an existing permission by merging incoming values with union semantics.
   * Only `extends`, `tools`, `skills`, and `methods` are merged — other fields are replaced.
   *
   * @param {object}   permission           - Permission definition with updated values. Must include `name`.
   * @param {string[]} [permission.extends] - Additional permission names to inherit from.
   * @param {string[]} [permission.tools]   - Additional tool names to grant. Supports wildcard patterns.
   * @param {string[]} [permission.skills]  - Additional skill names to grant. Supports wildcard patterns.
   * @param {string[]} [permission.methods] - Additional dispatcher method names to grant. Supports wildcard patterns.
   * @returns {Promise<object>} Updated permission document.
   * @throws {Error} If the permission is not found.
   */
  async updatePermission(permission, metadata = {}) {
    const existing = await this._getPermission(permission.name);
    if (!existing) throw new Error(`Permission "${permission.name}" not found`);
    const merged = {
      ...existing,
      extends: this._mergeStringArrays(existing.extends,  permission.extends),
      tools:   this._mergeStringArrays(existing.tools,    permission.tools),
      skills:  this._mergeStringArrays(existing.skills,   permission.skills),
      methods: this._mergeStringArrays(existing.methods,  permission.methods),
      models:  this._mergeStringArrays(existing.models,   permission.models),
    };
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
    return this._authorizationRepository.deletePermission(name, metadata);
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
   * `extends` and `permissions` are merged; `requiresApproval` is replaced entirely.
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
      extends:          this._mergeStringArrays(existing.extends, role.extends),
      permissions:      this._mergeStringArrays(existing.permissions, role.permissions),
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
    return this._authorizationRepository.deleteRole(name, metadata);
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
    const roleList = this._normalizeRoles(roles);
    for (const role of roleList) {
      const roleDef = await this._getRole(role);
      if (!roleDef) continue;
      const { tools } = await this._resolveRoleGrants(roleDef, new Set());
      if (this._matchesAny(toolName, tools)) return true;
    }
    return false;
  }

  /**
   * Model RBAC: true if a model is allowed for any of the roles — deny by default,
   * like tools, but ONLY once some permission grants models (see hasModelPermissions): a
   * deployment that never configured model permissions keeps every model open.
   * Patterns as for tools ('claude-*').
   */
  async isModelAllowed(model, roles, metadata = {}) {
    if (!(await this.hasModelPermissions())) return true;
    for (const role of this._normalizeRoles(roles)) {
      const roleDef = await this._getRole(role);
      if (!roleDef) continue;
      const { models } = await this._resolveRoleGrants(roleDef, new Set());
      if (this._matchesAny(model, models)) return true;
    }
    return false;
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
    const roleList = this._normalizeRoles(roles);
    for (const role of roleList) {
      const roleDef = await this._getRole(role);
      if (!roleDef) continue;
      const { skills } = await this._resolveRoleGrants(roleDef, new Set());
      if (this._matchesAny(skillName, skills)) return true;
    }
    return false;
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
    const roleList = this._normalizeRoles(roles);
    for (const role of roleList) {
      const roleDef = await this._getRole(role);
      if (!roleDef) continue;
      const { methods } = await this._resolveRoleGrants(roleDef, new Set());
      if (this._matchesAny(methodName, methods)) return true;
    }
    return false;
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
   * @returns {Promise<{ tools: Set<string>, skills: Set<string>, resources: Set<string>, prompts: Set<string>, methods: Set<string> }>}
   */
  async resolveGrants(roles, metadata = {}) {
    const roleList = this._normalizeRoles(roles);
    const tools = new Set(), skills = new Set(), resources = new Set(), prompts = new Set(), methods = new Set(), models = new Set();
    for (const role of roleList) {
      const roleDef = await this._getRole(role);
      if (!roleDef) continue;
      const grants = await this._resolveRoleGrants(roleDef, new Set());
      grants.tools.forEach(t     => tools.add(t));
      grants.skills.forEach(s    => skills.add(s));
      grants.resources.forEach(r => resources.add(r));
      grants.prompts.forEach(p   => prompts.add(p));
      grants.methods.forEach(m   => methods.add(m));
      (grants.models ?? []).forEach(m => models.add(m));
    }
    return { tools, skills, resources, prompts, methods, models };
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

  // ─── 7. Resolution helpers (private) ──────────────────────────────────────

  /**
   * Recursively resolves all grants for a role, following extends chains.
   * Visits extended roles first, then merges grants from each direct permission.
   * Cycle-safe via visitedRoles Set.
   *
   * @param {object} roleDef      - Role document.
   * @param {Set}    visitedRoles - Accumulator tracking already-visited role names.
   * @returns {Promise<{ tools: Set, skills: Set, resources: Set, prompts: Set }>}
   */
  async _resolveRoleGrants(roleDef, visitedRoles) {
    if (visitedRoles.has(roleDef.name)) {
      return { tools: new Set(), skills: new Set(), resources: new Set(), prompts: new Set(), methods: new Set(), models: new Set() };
    }
    visitedRoles.add(roleDef.name);

    const tools = new Set(), skills = new Set(), resources = new Set(), prompts = new Set(), methods = new Set(), models = new Set();

    for (const extendedRoleName of roleDef.extends || []) {
      const extendedRole = await this._getRole(extendedRoleName);
      if (extendedRole) {
        const grants = await this._resolveRoleGrants(extendedRole, visitedRoles);
        grants.tools.forEach(t     => tools.add(t));
        grants.skills.forEach(s    => skills.add(s));
        grants.resources.forEach(r => resources.add(r));
        grants.prompts.forEach(p   => prompts.add(p));
        grants.methods.forEach(m   => methods.add(m));
        (grants.models ?? []).forEach(m => models.add(m));
      }
    }

    for (const permName of roleDef.permissions || []) {
      const perm = await this._getPermission(permName);
      if (perm) {
        const grants = await this._resolvePermissionGrants(perm, new Set());
        grants.tools.forEach(t     => tools.add(t));
        grants.skills.forEach(s    => skills.add(s));
        grants.resources.forEach(r => resources.add(r));
        grants.prompts.forEach(p   => prompts.add(p));
        grants.methods.forEach(m   => methods.add(m));
        (grants.models ?? []).forEach(m => models.add(m));
      }
    }

    return { tools, skills, resources, prompts, methods, models };
  }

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
    if (visitedPerms.has(perm.name)) {
      return { tools: new Set(), skills: new Set(), resources: new Set(), prompts: new Set(), methods: new Set(), models: new Set() };
    }
    visitedPerms.add(perm.name);

    const tools = new Set(), skills = new Set(), resources = new Set(), prompts = new Set(), methods = new Set(), models = new Set();

    for (const extendedPermName of perm.extends || []) {
      const extendedPerm = await this._getPermission(extendedPermName);
      if (extendedPerm) {
        const grants = await this._resolvePermissionGrants(extendedPerm, visitedPerms);
        grants.tools.forEach(t     => tools.add(t));
        grants.skills.forEach(s    => skills.add(s));
        grants.resources.forEach(r => resources.add(r));
        grants.prompts.forEach(p   => prompts.add(p));
        grants.methods.forEach(m   => methods.add(m));
        (grants.models ?? []).forEach(m => models.add(m));
      }
    }

    (perm.tools     || []).forEach(t => tools.add(t));
    (perm.skills    || []).forEach(s => skills.add(s));
    (perm.resources || []).forEach(r => resources.add(r));
    (perm.prompts   || []).forEach(p => prompts.add(p));
    (perm.methods   || []).forEach(m => methods.add(m));
    (perm.models    || []).forEach(m => models.add(m));

    return { tools, skills, resources, prompts, methods, models };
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
    // Escape regex special chars except '*', then replace '*' with '.*'
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`).test(value);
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

  async _getPermission(name)  { return this._authorizationRepository.getPermission(name); }
  async _getRole(name)        { return this._authorizationRepository.getRole(name); }
  async _savePermission(perm) { this._modelPermsCache = null; return this._authorizationRepository.savePermission(perm); }
  async _saveRole(role)       { return this._authorizationRepository.saveRole(role); }
};