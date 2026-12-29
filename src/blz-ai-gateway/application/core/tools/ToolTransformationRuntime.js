// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const jsonSchema   = require('jsonschema');
const GatewayError = require('../../helper/GatewayError.js');
const ToolMappings = require('../../helper/ToolMappings.js');

/**
 * ToolTransformationRuntime — one compiled version of a tool transformation configuration
 *: the view of the MCP tools a Tenant gets, and the
 * translation of its calls back to the tools as their MCP servers publish them.
 *
 *   tools:
 *     debts__listDebtorDebts:          # tool name as registered in the gateway (connection prefix included)
 *       rename: consultar_deudas
 *       description: "…"
 *       hidden: false                  # true → the Tenant neither sees nor calls it
 *       inputSchema:
 *         exclude: [consumerAppId]     # hidden from the LLM; requestMapping gives its value
 *         fields:                      # top-level arguments: rename / description / format / enum
 *           debtorId: { rename: clienteId, description: "…" }
 *         add:                         # arguments that exist only for the LLM (inline schema, `required`)
 *           soloVencidas: { type: boolean, description: "…" }
 *       requestMapping:                # LLM args → original args. An object: one JSONata per original
 *         consumerAppId: "'BEE-AI'"    #   argument, over the default (renames reversed, `add` dropped);
 *         status: "soloVencidas ? 'OVERDUE' : undefined"   # undefined removes it. A string: the whole args.
 *       responseMapping: "{ 'deudas': debts }"   # JSONata over the result's value ("$" = identity)
 *       outputSchema: { … }            # replaces the original (dropped when there is a responseMapping)
 *       errorMapping:                  # upstream HTTP status, or `default` for any other error result
 *         404: { message: "…", hint: "…" }
 *         default: "{ 'message': 'No se pudo consultar.' }"
 *
 * The runtime is pure: no repository, no MCP call. The facade (phase 3) lists the registered
 * tools through transformTools(), resolves the name a caller used with resolveCall(), turns its
 * arguments with mapArgs(), calls the ORIGINAL tool (RBAC, limits, policies and cache keep
 * working on original names) and shapes the outcome with mapResult() / mapError().
 *
 * Every JSONata evaluation runs with jsonata's guardrails (`evaluationTimeoutMs`, `stackLimit`);
 * an expression that fails at runtime throws 400 (arguments) / 502 (result)
 * TOOL_TRANSFORMATION_FAILED.
 */

/** MCP tool name rule (SEP-986). */
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const ENTRY_KEYS = new Set(['rename', 'description', 'hidden', 'inputSchema', 'requestMapping', 'responseMapping', 'outputSchema', 'errorMapping']);
const INPUT_KEYS = new Set(['exclude', 'fields', 'add']);
const FIELD_KEYS = new Set(['rename', 'description', 'format', 'enum']);

const DEFAULT_TIMEOUT_MS = 200;
const DEFAULT_STACK      = 200;

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** The value of an MCP result: structuredContent, else the JSON of its first text block, else the text. */
function valueOf(result) {
  if (result?.structuredContent !== undefined) return result.structuredContent;
  const text = Array.isArray(result?.content) ? result.content.find(c => c?.type === 'text')?.text : (typeof result?.content === 'string' ? result.content : null);
  if (typeof text !== 'string') return result?.content ?? null;
  try { return JSON.parse(text); } catch { return text; }
}

/** An MCP result carrying `value`: its JSON as text, and as structuredContent when it is an object. */
function resultOf(value, extra = {}) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  return { ...extra, content: [{ type: 'text', text }], ...(isPlainObject(value) ? { structuredContent: value } : {}) };
}

/** JSONata yields sequences as arrays with extra flags; give back plain JSON. */
function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function transformationFailed(httpStatus, message, details) {
  return new GatewayError(httpStatus, 'TOOL_TRANSFORMATION_FAILED', message, { details });
}

module.exports = class ToolTransformationRuntime {

  /**
   * Checks a version's document. Without `tools` only its own shape and expressions are
   * checked; with the registered tools (original definitions) also what depends on them.
   *
   * @param {object}   document
   * @param {object}   [opts]
   * @param {object[]} [opts.tools] - Registered tools, original definitions.
   * @returns {{ errors: string[], warnings: string[] }}
   */
  static validate(document, { tools = null } = {}) {
    const errors = [];
    const warnings = [];

    if (!isPlainObject(document)) return { errors: ['the document must be an object with `tools`'], warnings };
    for (const key of Object.keys(document)) {
      if (key !== 'tools') errors.push(`unknown key "${key}" (expected "tools")`);
    }
    const entries = document.tools ?? {};
    if (!isPlainObject(entries)) return { errors: [...errors, '`tools` must be an object keyed by tool name'], warnings };

    const byName = tools ? new Map(tools.map(t => [t.name, t])) : null;
    const renames = new Map();   // new name → original

    for (const [name, entry] of Object.entries(entries)) {
      const at = `tools.${name}`;
      if (!isPlainObject(entry)) { errors.push(`${at}: must be an object`); continue; }
      for (const key of Object.keys(entry)) {
        if (!ENTRY_KEYS.has(key)) errors.push(`${at}: unknown key "${key}"`);
      }

      if (entry.hidden !== undefined && typeof entry.hidden !== 'boolean') errors.push(`${at}.hidden: must be true or false`);
      if (entry.description !== undefined && typeof entry.description !== 'string') errors.push(`${at}.description: must be a string`);

      if (entry.rename !== undefined) {
        if (typeof entry.rename !== 'string' || !TOOL_NAME.test(entry.rename)) {
          errors.push(`${at}.rename: "${entry.rename}" is not a valid MCP tool name (letters, digits, _ . -, up to 128)`);
        } else if (renames.has(entry.rename)) {
          errors.push(`${at}.rename: "${entry.rename}" is also the new name of "${renames.get(entry.rename)}"`);
        } else {
          renames.set(entry.rename, name);
        }
      }

      const input = entry.inputSchema;
      if (input !== undefined) {
        if (!isPlainObject(input)) {
          errors.push(`${at}.inputSchema: must be an object`);
        } else {
          for (const key of Object.keys(input)) {
            if (!INPUT_KEYS.has(key)) errors.push(`${at}.inputSchema: unknown key "${key}"`);
          }
          if (input.exclude !== undefined && !(Array.isArray(input.exclude) && input.exclude.every(f => typeof f === 'string'))) {
            errors.push(`${at}.inputSchema.exclude: must be a list of argument names`);
          }
          if (input.fields !== undefined) {
            if (!isPlainObject(input.fields)) errors.push(`${at}.inputSchema.fields: must be an object`);
            else {
              for (const [field, def] of Object.entries(input.fields)) {
                if (!isPlainObject(def)) { errors.push(`${at}.inputSchema.fields.${field}: must be an object`); continue; }
                for (const key of Object.keys(def)) {
                  if (!FIELD_KEYS.has(key)) errors.push(`${at}.inputSchema.fields.${field}: unknown key "${key}"`);
                }
                if ((input.exclude ?? []).includes(field)) errors.push(`${at}.inputSchema.fields.${field}: the argument is also excluded`);
              }
            }
          }
          if (input.add !== undefined && !isPlainObject(input.add)) errors.push(`${at}.inputSchema.add: must be an object`);
          // Visible argument names must be unique.
          const visible = ToolTransformationRuntime._visibleArgNames(input);
          const seen = new Set();
          for (const arg of visible) {
            if (seen.has(arg)) errors.push(`${at}.inputSchema: two arguments would be called "${arg}"`);
            seen.add(arg);
          }
        }
      }

      if (entry.requestMapping !== undefined) {
        if (typeof entry.requestMapping === 'string') {
          ToolTransformationRuntime._checkExpression(entry.requestMapping, `${at}.requestMapping`, errors);
        } else if (isPlainObject(entry.requestMapping)) {
          for (const [arg, expr] of Object.entries(entry.requestMapping)) {
            if (typeof expr !== 'string') errors.push(`${at}.requestMapping.${arg}: must be a JSONata expression (string)`);
            else ToolTransformationRuntime._checkExpression(expr, `${at}.requestMapping.${arg}`, errors);
          }
        } else {
          errors.push(`${at}.requestMapping: must be a JSONata expression or an object of expressions`);
        }
      }
      if (entry.responseMapping !== undefined) {
        if (typeof entry.responseMapping !== 'string') errors.push(`${at}.responseMapping: must be a JSONata expression (string)`);
        else ToolTransformationRuntime._checkExpression(entry.responseMapping, `${at}.responseMapping`, errors);
      }
      if (entry.outputSchema !== undefined && !isPlainObject(entry.outputSchema)) errors.push(`${at}.outputSchema: must be a JSON Schema object`);
      if (entry.errorMapping !== undefined) {
        if (!isPlainObject(entry.errorMapping)) errors.push(`${at}.errorMapping: must be an object keyed by HTTP status or "default"`);
        else {
          for (const [key, value] of Object.entries(entry.errorMapping)) {
            if (key !== 'default' && !/^[1-5]\d\d$/.test(key)) errors.push(`${at}.errorMapping: "${key}" is not an HTTP status or "default"`);
            if (typeof value === 'string') ToolTransformationRuntime._checkExpression(value, `${at}.errorMapping.${key}`, errors);
            else if (!isPlainObject(value)) errors.push(`${at}.errorMapping.${key}: must be an object or a JSONata expression`);
          }
        }
      }

      if (!byName) continue;
      const tool = byName.get(name);
      if (!tool) { warnings.push(`${at}: there is no registered tool "${name}"`); continue; }
      for (const stale of ToolTransformationRuntime._missingArgs(entry, tool)) {
        warnings.push(`${at}: the tool has no argument "${stale}"`);
      }
      if (isPlainObject(entry.inputSchema)) {
        const seen = new Set();
        for (const arg of ToolTransformationRuntime._visibleProperties(tool.inputSchema, entry.inputSchema)) {
          if (seen.has(arg)) errors.push(`${at}.inputSchema: two arguments would be called "${arg}"`);
          seen.add(arg);
        }
      }
      const mapped = isPlainObject(entry.requestMapping) ? Object.keys(entry.requestMapping) : null;
      const required = tool.inputSchema?.required ?? [];
      for (const excluded of entry.inputSchema?.exclude ?? []) {
        if (required.includes(excluded) && typeof entry.requestMapping !== 'string' && !mapped?.includes(excluded)) {
          errors.push(`${at}.inputSchema.exclude: "${excluded}" is required by the tool, so requestMapping must give its value`);
        }
      }
    }

    if (byName) {
      for (const [newName, original] of renames) {
        const other = byName.get(newName);
        if (other && newName !== original) {
          const otherEntry = entries[newName];
          // Taken unless that tool is itself hidden or renamed away for the Tenant.
          if (!otherEntry?.hidden && !otherEntry?.rename) {
            errors.push(`tools.${original}.rename: "${newName}" is already the name of another tool`);
          }
        }
      }
    }

    // The shape check and the check against the registered tool can find the same collision.
    return { errors: [...new Set(errors)], warnings };
  }

  /**
   * @param {object} document - A version's document ({ tools }). Must pass validate().
   * @param {object} [opts]
   * @param {{configuration: string, version: string}} [opts.ref] - Which version this is (traces).
   * @param {number} [opts.evaluationTimeoutMs=200]
   * @param {number} [opts.stackLimit=200]
   */
  constructor(document, { ref = null, evaluationTimeoutMs = DEFAULT_TIMEOUT_MS, stackLimit = DEFAULT_STACK } = {}) {
    const { errors } = ToolTransformationRuntime.validate(document);
    if (errors.length) {
      throw new GatewayError(400, 'INVALID_TOOL_TRANSFORMATION', `Invalid tool transformation: ${errors.join('; ')}`, { details: { errors } });
    }

    this.ref = ref;
    const options = { timeout: evaluationTimeoutMs, stack: stackLimit };
    this._entries = new Map();   // original name → compiled entry
    this._byVisible = new Map(); // renamed name → original name

    for (const [name, entry] of Object.entries(document.tools ?? {})) {
      const compiled = {
        source: entry,
        visibleName: entry.rename || name,
        requestMapping: null,
        responseMapping: ToolMappings.compileResponseMapping(entry.responseMapping, options),
        errorMapping: ToolMappings.compileErrorMapping(entry.errorMapping, options),
      };
      if (typeof entry.requestMapping === 'string') {
        compiled.requestMapping = { whole: ToolMappings.compileExpression(entry.requestMapping, options) };
      } else if (isPlainObject(entry.requestMapping)) {
        compiled.requestMapping = { args: Object.fromEntries(Object.entries(entry.requestMapping).map(([arg, expr]) => [arg, ToolMappings.compileExpression(expr, options)])) };
      }
      this._entries.set(name, compiled);
      if (entry.rename && !entry.hidden) this._byVisible.set(entry.rename, name);
    }
  }

  /** Whether the version transforms this (original) tool at all. */
  has(originalName) {
    return this._entries.has(originalName);
  }

  /** The name a Tenant sees for an original tool, or null when it is hidden. */
  visibleName(originalName) {
    const entry = this._entries.get(originalName);
    if (!entry) return originalName;
    return entry.source.hidden ? null : entry.visibleName;
  }

  /**
   * Which original tool a name the caller used refers to.
   * @returns {string|null} The original name, or null when the caller can't see that name
   *   (an original that is hidden or renamed away for the Tenant).
   */
  resolveCall(name) {
    if (this._byVisible.has(name)) return this._byVisible.get(name);
    const entry = this._entries.get(name);
    if (entry && (entry.source.hidden || entry.source.rename)) return null;
    return name;
  }

  /**
   * The tool as the Tenant sees it, or null when hidden. Never mutates `tool`.
   * Annotations are kept, with `annotations.transformation` = { originalName, configuration, version }.
   */
  transformTool(tool) {
    const entry = this._entries.get(tool?.name);
    if (!entry) return tool;
    const source = entry.source;
    if (source.hidden) return null;

    const out = clone(tool);
    out.name = entry.visibleName;
    if (source.description !== undefined) out.description = source.description;
    out.inputSchema = this._transformInputSchema(tool.inputSchema, source.inputSchema);
    if (source.outputSchema) out.outputSchema = clone(source.outputSchema);
    else if (entry.responseMapping) delete out.outputSchema;   // the original no longer describes the result
    out.annotations = {
      ...(out.annotations ?? {}),
      transformation: {
        originalName: tool.name,
        ...(this.ref ? { configuration: this.ref.configuration, version: this.ref.version } : {}),
        ...(ToolTransformationRuntime._missingArgs(source, tool).length ? { stale: true } : {}),
      },
    };
    return out;
  }

  /** transformTool() over a list, hidden tools left out. */
  transformTools(tools = []) {
    return tools.map(t => this.transformTool(t)).filter(Boolean);
  }

  /**
   * The arguments for the original tool, from the arguments the caller sent under the
   * transformed schema (validated against it first: 400 like any invalid call).
   *
   * @param {object} tool - The ORIGINAL tool definition.
   * @param {object} args - Arguments the caller sent.
   * @returns {Promise<object>}
   */
  async mapArgs(tool, args = {}) {
    const entry = this._entries.get(tool?.name);
    if (!entry) return args;

    const schema = this._transformInputSchema(tool.inputSchema, entry.source.inputSchema);
    const check = jsonSchema.validate(args, schema);
    if (!check.valid) {
      const errors = check.errors.map(e => `  - ${e.property}: ${e.message}`).join('\n');
      throw new GatewayError(400, 'INVALID_TOOL_ARGUMENTS', `Invalid arguments for tool "${entry.visibleName}":\n${errors}\nArguments received:\n${JSON.stringify(args)}`);
    }

    const mapping = entry.requestMapping;
    if (mapping?.whole) {
      const result = plain(await this._evaluate(mapping.whole, args, 400, entry, 'requestMapping'));
      if (!isPlainObject(result)) throw transformationFailed(400, `requestMapping of tool "${entry.visibleName}" must produce an object`, { tool: tool.name });
      return result;
    }

    const out = this._defaultArgs(args, entry.source.inputSchema);
    for (const [arg, expr] of Object.entries(mapping?.args ?? {})) {
      const value = plain(await this._evaluate(expr, args, 400, entry, `requestMapping.${arg}`));
      if (value === undefined) delete out[arg];
      else out[arg] = value;
    }
    return out;
  }

  /**
   * Shapes a successful result with the responseMapping. Error results and tools without a
   * responseMapping come back unchanged.
   *
   * @param {string} originalName
   * @param {object} result - MCP result ({ content, structuredContent?, isError? }).
   * @returns {Promise<object>}
   */
  async mapResult(originalName, result) {
    const entry = this._entries.get(originalName);
    if (!entry?.responseMapping || result?.isError) return result;
    const value = plain(await this._evaluate(entry.responseMapping, valueOf(result), 502, entry, 'responseMapping'));
    return resultOf(value, result?._meta ? { _meta: result._meta } : {});
  }

  /**
   * The mapped result for an error of the original tool, or null when no errorMapping
   * applies (the caller then propagates the error as it is). Like blz-mcp-restserver's
   * errorMapping, a match is a normal (non-error) result the LLM can act on.
   *
   * @param {string} originalName
   * @param {object} error
   * @param {number|null} [error.status] - Upstream HTTP status (UpstreamError), null for a plain error result.
   * @param {*}           [error.data]   - Error body / the error result's value.
   * @returns {Promise<object|null>}
   */
  async mapError(originalName, { status = null, data = null } = {}) {
    const entry = this._entries.get(originalName);
    const mappings = entry?.errorMapping;
    if (!mappings) return null;
    const mapping = (status != null ? mappings[String(status)] : undefined) ?? mappings.default;
    if (mapping === undefined) return null;

    const extra = status != null ? { httpStatus: status } : {};
    if (typeof mapping !== 'function') return resultOf({ ...extra, ...mapping });
    let mapped;
    try {
      mapped = plain(await mapping(data));
    } catch (err) {
      throw transformationFailed(502, `errorMapping of tool "${entry.visibleName}" failed: ${ToolTransformationRuntime._reason(err)}`, { tool: originalName, at: `errorMapping.${status ?? 'default'}` });
    }
    return resultOf(isPlainObject(mapped) ? { ...extra, ...mapped } : { ...extra, message: mapped });
  }

  // ── private ────────────────────────────────────────────────────────────────

  _transformInputSchema(original, input = {}) {
    const schema = clone(original) ?? {};
    if (!schema.type) schema.type = 'object';
    const properties = schema.properties ?? {};
    let required = [...(schema.required ?? [])];
    const exclude = input?.exclude ?? [];
    const fields = input?.fields ?? {};

    const next = {};
    for (const [name, def] of Object.entries(properties)) {
      if (exclude.includes(name)) continue;
      const field = fields[name];
      if (!field) { next[name] = def; continue; }
      const prop = { ...def };
      if (field.description !== undefined) prop.description = field.description;
      if (field.format !== undefined) prop.format = field.format;
      if (field.enum !== undefined) prop.enum = field.enum;
      next[field.rename || name] = prop;
    }
    required = required
      .filter(r => !exclude.includes(r))
      .map(r => fields[r]?.rename || r);

    for (const [name, def] of Object.entries(input?.add ?? {})) {
      next[name] = ToolMappings.buildInlineSchema(def);
      if (def.required && !required.includes(name)) required.push(name);
    }

    schema.properties = next;
    if (required.length) schema.required = required;
    else delete schema.required;
    return schema;
  }

  /** Default translation: renamed arguments back to their original names, `add`-only ones dropped. */
  _defaultArgs(args, input = {}) {
    const fields = input?.fields ?? {};
    const back = new Map(Object.entries(fields).filter(([, f]) => f.rename).map(([name, f]) => [f.rename, name]));
    const added = new Set(Object.keys(input?.add ?? {}));
    const out = {};
    for (const [key, value] of Object.entries(args ?? {})) {
      if (back.has(key)) out[back.get(key)] = value;
      else if (!added.has(key)) out[key] = value;
    }
    return out;
  }

  async _evaluate(expr, input, httpStatus, entry, at) {
    try {
      return await expr.evaluate(input);
    } catch (err) {
      throw transformationFailed(httpStatus, `${at} of tool "${entry.visibleName}" failed: ${ToolTransformationRuntime._reason(err)}`, { at, code: err.code });
    }
  }

  static _visibleArgNames(input) {
    const fields = input.fields ?? {};
    const names = Object.keys(fields).filter(f => !(input.exclude ?? []).includes(f)).map(f => fields[f]?.rename || f);
    return [...names, ...Object.keys(input.add ?? {})];
  }

  /** Visible argument names of the transformed schema, in order and with duplicates (to detect collisions). */
  static _visibleProperties(original, input = {}) {
    const fields = input.fields ?? {};
    const exclude = input.exclude ?? [];
    const names = Object.keys(original?.properties ?? {})
      .filter(n => !exclude.includes(n))
      .map(n => fields[n]?.rename || n);
    return [...names, ...Object.keys(input.add ?? {})];
  }

  /** Arguments the entry refers to (exclude / fields) that the tool's schema doesn't have. */
  static _missingArgs(entry, tool) {
    const props = tool?.inputSchema?.properties ?? {};
    const referenced = [...(entry?.inputSchema?.exclude ?? []), ...Object.keys(entry?.inputSchema?.fields ?? {})];
    return referenced.filter(arg => !(arg in props));
  }

  /** jsonata throws plain objects ({ code, value }) for its guardrails (D1011 stack, D1012 timeout). */
  static _reason(err) {
    if (err?.code === 'D1011') return `expression too deep (stack limit ${err.value})`;
    if (err?.code === 'D1012') return `expression took too long (limit ${err.value} ms)`;
    return err?.message ?? err?.code ?? String(err);
  }

  static _checkExpression(expr, at, errors) {
    try {
      ToolMappings.compileExpression(expr);
    } catch (err) {
      errors.push(`${at}: invalid JSONata (${ToolTransformationRuntime._reason(err)})`);
    }
  }
};
