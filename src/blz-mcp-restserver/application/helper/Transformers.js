// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Transformers.js
'use strict';
const log = require('../../../blz-ai-gateway/application/helper/Log.js').get('Transformers');

// Loaded on first call: jsonata only when a tool declares request/response/error mappings,
// mammoth/pdf-parse only when a .docx/.pdf document is actually converted.
const pdfParse = (buffer) => require('pdf-parse-new')(buffer);
const mammoth  = { convertToMarkdown: (input) => require('mammoth').convertToMarkdown(input) };
// JSONata mappings and inline schemas: the engine shared with the gateway's per-Tenant tool
// transformations. jsonata itself still loads on first use.
const ToolMappings = require('../../../blz-ai-gateway/application/helper/ToolMappings.js');

/**
 * Transformers
 *
 * Unified transformation class. Consolidates:
 *   - Swagger/OpenAPI → MCP tool schemas
 *   - Tool call params → HTTP request (headers / query / body)
 *   - HTTP response   → tool response
 *   - Document (.md / .docx / .pdf) → markdown text
 *
 * Supports an optional transform config (YAML/JSON) per swagger that handles:
 *   - Missing operationId  → fallback to a custom extension field
 *   - operationId rename   → override the tool name via opConfig.rename
 *   - Composite headers    → expand into individual input fields (e.g. X-QueryString)
 *   - Field exclusions     → hide gateway-managed fields from the LLM
 *   - Request mapping      → JSONata expressions to build the HTTP request
 *   - Response mapping     → JSONata expressions to shape the tool response
 *
 * Usage:
 *   const t = new Transformers();
 *   await t.compile(swagger, config);   // once at startup
 *   const tools    = t.getTools();
 *   const request  = t.buildRequest(operationId, params);
 *   const response = t.transformResponse(operationId, rawResponse);
 */
module.exports = class Transformers {

  constructor() {
    // compiled is populated by compile() and consumed by getTools / buildRequest / transformResponse
    this._compiled = null;
    this._skipped  = [];
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PUBLIC API
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Compiles swagger + optional transform config into an internal structure.
   * Must be called once before getTools / buildRequest / transformResponse.
   *
   * @param {object} swagger     - parsed OpenAPI / Swagger document
   * @param {object} config      - parsed transform config (from YAML), or null
   * @param {string} serviceName - prefix added to every tool name
   */
  async compile(swagger, config, serviceName) {
    const skipped = [];
    const compiled = {};
    // BlazedPath-generated services read the payload itself, so they set bodyEnvelope: false.
    this._bodyEnvelope = !(config && config.bodyEnvelope === false);

    for (const [path, methods] of Object.entries(swagger.paths || {})) {
      for (const [method, operation] of Object.entries(methods)) {

        // ── Resolve operationId (from swagger or custom extension field) ──
        const operationId = this._resolveOperationId(operation, config);
        if (!operationId) {
          skipped.push(`${method.toUpperCase()} ${path}`);
          continue;
        }

        if (operation['x-mcp-enabled'] === false) continue;

        // opConfig is always looked up by the original operationId
        const opConfig = config?.operations?.[operationId] || {};

        // ── Apply rename if configured ───────────────────────────────────
        // rename overrides the key used in compiled{} and in the tool name,
        // while operationId still points to the correct opConfig entry above.
        const toolOperationId = opConfig.rename || operationId;

        // ── Build inputSchema ────────────────────────────────────────────
        const { properties, required, contentType } = this._buildInputSchema(
          operation, swagger, opConfig
        );

        // ── Build outputSchema ───────────────────────────────────────────
        const outputSchema = this._extractOutputSchema(operation, swagger);

        // ── Compile JSONata expressions ──────────────────────────────────
        const requestMapping  = this._compileRequestMapping(opConfig.requestMapping);
        const responseMapping = this._compileResponseMapping(opConfig.responseMapping);
        const errorMapping    = this._compileErrorMapping(opConfig.errorMapping);

        // ── Build routing metadata ───────────────────────────────────────
        const routing = this._buildRouting(operation, path, method, opConfig);
        // contentType is 'application/json' unless the operation ONLY declares
        // a multipart/form-data body (see _buildInputSchema) — existing JSON
        // operations are completely unaffected.
        routing.contentType  = contentType;
        routing.binaryFields = Object.entries(properties)
          .filter(([, def]) => def.format === 'binary')
          .map(([fieldName]) => fieldName);

        compiled[toolOperationId] = {
          tool: {
            name: `${serviceName}__${toolOperationId}`,
            description:
              opConfig.description      ||
              operation.summary         ||
              operation.description     ||
              `${method.toUpperCase()} ${path}`,
            inputSchema: {
              type: 'object',
              properties,
              ...(required.length > 0 && { required })
            },
            ...(outputSchema && { outputSchema })
          },
          routing,
          requestMapping,
          responseMapping,
          errorMapping
        };
      }
    }

    if (skipped.length > 0) {
      log.warn(
        'Skipped operations (no operationId found):\n' +
        skipped.map(s => `  - ${s}`).join('\n')
      );
    }

    this._compiled = compiled;
    this._skipped  = skipped;
  }

  /**
   * Returns all MCP tool schemas ready to send to the LLM,
   * plus the list of operations that were skipped during compile.
   *
   * @returns {{ tools: object[], skipped: string[] }}
   */
  getTools() {
    this._assertCompiled();
    return {
      tools:   Object.values(this._compiled).map(entry => entry.tool),
      skipped: this._skipped
    };
  }

  /**
   * Builds the HTTP request object from tool call params.
   * Applies JSONata requestMapping if configured, otherwise passes params through.
   *
   * @param {string} operationId - may be the renamed id (toolOperationId)
   * @param {object} params      - raw params from the LLM tool call
   * @returns {{ method, path, headers, query, body }}
   */
  async buildRequest(operationId, params) {
    this._assertCompiled();
    const entry = this._compiled[operationId];
    if (!entry) throw new Error(`[Transformers] Unknown operationId: ${operationId}`);

    const { routing, requestMapping } = entry;
    const headers = {};
    const query   = {};
    let   body    = null;

    if (requestMapping) {
      // Apply each JSONata expression per section
      if (requestMapping.headers) {
        for (const [headerName, expr] of Object.entries(requestMapping.headers)) {
          headers[headerName] = await expr.evaluate(params);
        }
      }
      if (requestMapping.query) {
        for (const [paramName, expr] of Object.entries(requestMapping.query)) {
          const val = await expr.evaluate(params);
          if (val !== undefined && val !== null) query[paramName] = val;
        }
      }
      if (requestMapping.body) {
        body = await requestMapping.body.evaluate(params);
      }
    } else {
      // No mapping — distribute params by their kind in routing metadata
      for (const [key, val] of Object.entries(params)) {
        if (routing.headerParams.includes(key)) {
          headers[key] = val;
        } else if (routing.queryParams.includes(key)) {
          query[key] = val;
        }
      }
      if (routing.hasBody) {
        // multipart/form-data fields must stay flat (no {data:...} envelope) —
        // _executeRequest turns this object into a FormData part per key.
        if (routing.contentType === 'multipart/form-data') {
          body = params;
        } else if (this._bodyEnvelope) {
          body = { data: params };
        } else {
          body = {};
          for (const [key, val] of Object.entries(params)) {
            if (!routing.headerParams.includes(key) && !routing.queryParams.includes(key)) body[key] = val;
          }
        }
      }
    }

    // Interpolate path params  e.g. /debts/{debtId}
    let resolvedPath = routing.path;
    for (const pathParam of routing.pathParams) {
      resolvedPath = resolvedPath.replace(`{${pathParam}}`, params[pathParam]);
    }

    return {
      method:      routing.method,
      path:        resolvedPath,
      headers,
      query,
      body,
      contentType:  routing.contentType,
      binaryFields: routing.binaryFields
    };
  }

  /**
   * Transforms the raw HTTP response using the configured responseMapping.
   * If no mapping is configured, returns the response as-is.
   *
   * @param {string} operationId - may be the renamed id (toolOperationId)
   * @param {object} rawResponse
   * @returns {object}
   */
  async transformResponse(operationId, rawResponse) {
    this._assertCompiled();
    const entry = this._compiled[operationId];
    if (!entry) throw new Error(`[Transformers] Unknown operationId: ${operationId}`);

    const { responseMapping } = entry;
    if (!responseMapping) return rawResponse;

    return responseMapping.evaluate(rawResponse);
  }

  /**
   * Applies an errorMapping for a specific HTTP status code.
   * Returns the mapped response object if a matching errorMapping entry exists,
   * or null if no mapping is configured for this status (caller should treat it
   * as a plain HTTP error).
   *
   * errorMapping shape in the transform YAML:
   *   errorMapping:
   *     422:
   *       message: "Active arrangement already exists for this account."
   *       hint: "Call get_arrangements to check for active arrangements."
   *     404:
   *       message: "Account not found."
   *
   * The mapping value can be either:
   *   - A plain object  → returned as-is (merged with httpStatus for context).
   *   - A JSONata string → evaluated against the raw error response body.
   *
   * @param {string} operationId - may be the renamed id (toolOperationId)
   * @param {number} status      - HTTP status code
   * @param {object} rawData     - Raw response body from the API
   * @returns {object|null}
   */
  async transformErrorResponse(operationId, status, rawData) {
    this._assertCompiled();
    const entry = this._compiled[operationId];
    if (!entry?.errorMapping) return null;

    const mapping = entry.errorMapping[status] ?? entry.errorMapping[String(status)];
    if (!mapping) return null;

    // Plain object mapping — return directly, adding httpStatus for context
    if (typeof mapping !== 'function') {
      return { httpStatus: status, ...mapping };
    }

    // JSONata expression — evaluate against raw error body. jsonata's evaluate() is
    // async: the result must be awaited (spreading the Promise used to drop it, so a
    // JSONata errorMapping returned only { httpStatus }). A non-object result (e.g. a
    // string) becomes the message. JSON round trip: jsonata sequences carry extra flags.
    try {
      const result = await mapping(rawData);
      if (result === undefined || result === null) return { httpStatus: status };
      const value = JSON.parse(JSON.stringify(result));
      return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? { httpStatus: status, ...value }
        : { httpStatus: status, message: value };
    } catch {
      return { httpStatus: status, rawError: rawData };
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // DOCUMENTS — .md / .docx / .pdf → markdown text
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Converts a document buffer to markdown text.
   *
   * @param {Buffer} buffer
   * @param {string} filePath - used to detect extension
   * @returns {Promise<string>}
   */
  async toMarkdown(buffer, filePath) {
    const path = require('path');
    const ext  = path.extname(filePath).toLowerCase();

    switch (ext) {
      case '.md':
        return buffer.toString('utf8');

      case '.docx': {
        const result = await mammoth.convertToMarkdown({ buffer });
        return result.value;
      }

      case '.pdf': {
        const result = await pdfParse(buffer);
        return result.text;
      }

      default:
        throw new Error(
          `Unsupported document type: "${ext}". Supported: .md, .docx, .pdf`
        );
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PRIVATE — compile helpers
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Resolves operationId using:
   *   1. operation.operationId  (standard OpenAPI)
   *   2. operation[config.operationId]  (custom extension field, e.g. x-backend-operation)
   *   3. null → caller will log and skip
   */
  _resolveOperationId(operation, config) {
    if (operation.operationId) return operation.operationId;
    if (config?.operationId && operation[config.operationId]) {
      return operation[config.operationId];
    }
    return null;
  }

  /**
   * Builds the inputSchema properties + required array for a single operation.
   * Handles:
   *   - X-QueryString expansion      (from opConfig.inputSchema.parameters[x].expand)
   *   - Field exclusions             (from opConfig.inputSchema.exclude)
   *   - Description overrides        (from opConfig.inputSchema.parameters[x].description)
   *   - Body field overrides         (from opConfig.inputSchema.body.expand or opConfig.inputSchema.fields)
   *   - Inline nested object schemas (from opConfig.inputSchema.body.expand[x].properties)
   *   - Tool description             (from opConfig.description)
   *   - Standard params              (path / query / header without expansion)
   *   - Request body                 (OpenAPI 3 requestBody + Swagger 2 body param)
   */
  _buildInputSchema(operation, swagger, opConfig) {
    const properties = {};
    const required   = [];

    const expandConfig  = opConfig.inputSchema?.parameters || {};
    const excludeList   = opConfig.inputSchema?.exclude    || [];

    // ── Parameters (path / query / header) ──────────────────────────────
    for (const param of operation.parameters || []) {
      if (param.in === 'body') continue;
      if (excludeList.includes(param.name)) continue;

      const paramOverride = expandConfig[param.name];

      // Composite header → expand into individual fields
      if (paramOverride?.expand) {
        for (const [fieldName, fieldDef] of Object.entries(paramOverride.expand)) {
          properties[fieldName] = {
            type:        fieldDef.type        || 'string',
            description: fieldDef.description || fieldName,
            ...(fieldDef.enum && { enum: fieldDef.enum })
          };
          if (fieldDef.required) required.push(fieldName);
        }
        continue;
      }

      // Regular param — optionally override description or rename from config.
      // If a rename is configured, the LLM sees the new name; the requestMapping
      // is responsible for mapping it back to the original API param name.
      const fieldName = paramOverride?.rename || param.name;
      properties[fieldName] = {
        type: param.schema?.type || param.type || 'string',
        description:
          paramOverride?.description ||
          param.description          ||
          fieldName
      };
      if (param.required) required.push(fieldName);
    }

    // Merge body.expand overrides (new style) with fields overrides (legacy style).
    // body.expand entries that contain a `properties` key are treated as full inline
    // schema definitions — they replace the swagger-derived schema for that field
    // entirely, allowing nested object descriptions to be overridden in the YAML
    // without modifying the swagger (e.g. the `address` object in createDebtorAddress).
    const bodyExpand    = opConfig.inputSchema?.body?.expand || {};
    const fieldOverrides = {
      ...(opConfig.inputSchema?.fields || {}),
      ...bodyExpand
    };

    // Collect fields that carry a full inline schema — either an object with
    // `properties` or an array with `items`. These bypass _extractBodyProperties
    // and are emitted directly via _buildInlineSchema.
    const inlineSchemas = {};
    for (const [fieldName, fieldDef] of Object.entries(bodyExpand)) {
      if (fieldDef?.properties || fieldDef?.items) {
        inlineSchemas[fieldName] = fieldDef;
      }
    }

    // ── Request body — OpenAPI 3 ─────────────────────────────────────────
    // Prefer application/json when both content types are declared, so
    // operations already relying on the JSON path keep their exact prior
    // behavior. multipart/form-data is only picked up when it's the sole
    // body content type (e.g. file-upload endpoints like audio transcription).
    const jsonBodySchema      = operation.requestBody?.content?.['application/json']?.schema;
    const multipartBodySchema = operation.requestBody?.content?.['multipart/form-data']?.schema;
    const bodySchema  = jsonBodySchema || multipartBodySchema;
    const contentType = jsonBodySchema ? 'application/json'
      : (multipartBodySchema ? 'multipart/form-data' : 'application/json');
    if (bodySchema) {
      this._extractBodyProperties(
        bodySchema, swagger, properties, required, excludeList, fieldOverrides, inlineSchemas
      );
    }

    // ── Request body — Swagger 2 ─────────────────────────────────────────
    const bodyParam = (operation.parameters || []).find(p => p.in === 'body');
    if (bodyParam?.schema) {
      const resolved = this._resolveRef(bodyParam.schema, swagger);
      if (resolved) {
        this._extractBodyProperties(
          resolved, swagger, properties, required, excludeList, fieldOverrides, inlineSchemas
        );
      }
    }

    // multipart file fields arrive from the swagger as `{type: string, format: binary}`.
    // MCP tool args are JSON, so the LLM must send the file as base64 — make that explicit.
    for (const def of Object.values(properties)) {
      if (def.format === 'binary') {
        def.description = (def.description ? def.description + ' ' : '') +
          'Provide as a base64-encoded string.';
      }
    }

    return { properties, required, contentType };
  }

  /**
   * Builds a JSON Schema object from an inline field definition written in the
   * transform YAML (a body.expand entry with its own `properties` or `items`).
   * See ToolMappings.buildInlineSchema.
   */
  _buildInlineSchema(fieldDef) {
    return ToolMappings.buildInlineSchema(fieldDef);
  }

  /**
   * Builds routing metadata for an operation.
   * Composite headers (expanded) are recorded with their expanded field names
   * so buildRequest knows how to reconstruct them.
   */
  _buildRouting(operation, path, method, opConfig) {
    const expandConfig = opConfig.inputSchema?.parameters || {};

    const pathParams   = [];
    const queryParams  = [];
    const headerParams = [];

    for (const param of operation.parameters || []) {
      if (param.in === 'path')   pathParams.push(param.name);
      if (param.in === 'query')  queryParams.push(param.name);

      if (param.in === 'header') {
        // If this header is expanded, record the expanded field names instead
        if (expandConfig[param.name]?.expand) {
          // expanded fields are handled by requestMapping — not listed here
        } else {
          headerParams.push(param.name);
        }
      }
    }

    return {
      method: method.toUpperCase(),
      path,
      pathParams,
      queryParams,
      headerParams,
      hasBody: !!(
        (operation.parameters || []).find(p => p.in === 'body') ||
        operation.requestBody
      )
    };
  }

  /**
   * Compiles requestMapping (headers / query / body) into JSONata expressions,
   * or null. See ToolMappings.compileRequestMapping.
   */
  _compileRequestMapping(requestMapping) {
    return ToolMappings.compileRequestMapping(requestMapping);
  }

  /**
   * Compiles responseMapping into a JSONata expression; null when there is none
   * or it is the identity "$". See ToolMappings.compileResponseMapping.
   */
  _compileResponseMapping(responseMapping) {
    return ToolMappings.compileResponseMapping(responseMapping);
  }

  /**
   * Compiles errorMapping (status → plain object, or JSONata string → evaluator),
   * or null. See ToolMappings.compileErrorMapping.
   */
  _compileErrorMapping(errorMapping) {
    return ToolMappings.compileErrorMapping(errorMapping);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PRIVATE — Swagger schema helpers
  // ─────────────────────────────────────────────────────────────────────────

  _extractOutputSchema(operation, swagger) {
    const responses      = operation.responses || {};
    const successResponse = responses['200'] || responses['201'];
    if (!successResponse) return null;

    const oa3Schema = successResponse.content?.['application/json']?.schema;
    if (oa3Schema) return this._buildPropertySchema(oa3Schema, swagger, undefined, new Set());

    const sw2Schema = successResponse.schema;
    if (sw2Schema) return this._buildPropertySchema(sw2Schema, swagger, undefined, new Set());

    return null;
  }

  _extractBodyProperties(schema, swagger, properties, required, excludeList = [], fieldOverrides = {}, inlineSchemas = {}, expanding = new Set()) {
    const resolved = this._resolveRef(schema, swagger, new Set());
    if (!resolved?.properties) return;

    for (const [propName, propDef] of Object.entries(resolved.properties)) {
      if (excludeList.includes(propName)) continue;

      // If the YAML defines a full inline schema for this field (i.e. it has its
      // own `properties` or `items`), use it directly instead of the swagger-derived
      // schema, emitting it under the renamed key if a rename is configured.
      if (inlineSchemas[propName]) {
        const inlineDef   = inlineSchemas[propName];
        const emitName    = inlineDef.rename || propName;
        properties[emitName] = this._buildInlineSchema(inlineDef);
        if (inlineDef.required) required.push(emitName);
        continue;
      }

      const override      = fieldOverrides[propName] || {};
      const descOverride  = override.description;
      const emitName      = override.rename || propName;   // ← rename support
      const builtProp     = this._buildPropertySchema(propDef, swagger, descOverride, expanding);

      // Apply format override from YAML if present (e.g. date fields)
      if (override.format) builtProp.format = override.format;

      // Apply field overrides and excludes to nested properties under 'data'
      if (propName === 'data' && builtProp.properties) {
        const filteredProps  = {};
        const renamedRequired = [];

        for (const [childName, childDef] of Object.entries(builtProp.properties)) {
          if (excludeList.includes(childName)) continue;

          // Inline schema for a child of `data`
          if (inlineSchemas[childName]) {
            const childInline    = inlineSchemas[childName];
            const childEmitName  = childInline.rename || childName;
            filteredProps[childEmitName] = this._buildInlineSchema(childInline);
            continue;
          }

          const childOverride  = fieldOverrides[childName] || {};
          const childEmitName  = childOverride.rename || childName;   // ← rename support
          const childDesc      = childOverride.description;
          filteredProps[childEmitName] = childDesc
            ? { ...childDef, description: childDesc }
            : childDef;
          if (childOverride.format) filteredProps[childEmitName].format = childOverride.format;
        }

        // Rebuild required[], translating any original names that were renamed
        if (builtProp.required) {
          for (const r of builtProp.required) {
            if (excludeList.includes(r)) continue;
            const rOverride = fieldOverrides[r] || {};
            renamedRequired.push(rOverride.rename || r);
          }
        }

        builtProp.properties = filteredProps;
        if (renamedRequired.length > 0) builtProp.required = renamedRequired;
        else delete builtProp.required;
      }

      properties[emitName] = builtProp;
    }

    // Rebuild top-level required[], translating renamed fields
    for (const r of resolved.required || []) {
      if (excludeList.includes(r)) continue;
      const rOverride = fieldOverrides[r] || {};
      const emitR     = rOverride.rename || r;
      if (!required.includes(emitR)) required.push(emitR);
    }
  }

  _buildPropertySchema(propDef, swagger, descriptionOverride, expanding = new Set()) {
    const ref = propDef?.$ref;
    if (ref && expanding.has(ref)) return { type: 'object' };

    const resolved = this._resolveRef(propDef, swagger, new Set());
    if (!resolved) return { type: 'string' };

    const childExpanding = ref ? new Set([...expanding, ref]) : expanding;
    const schema = {};

    if (resolved.type)    schema.type    = resolved.type;
    if (resolved.format)  schema.format  = resolved.format;
    if (resolved.enum)    schema.enum    = resolved.enum;
    if (resolved.default !== undefined) schema.default = resolved.default;
    if (resolved.nullable !== undefined) schema.nullable = resolved.nullable;

    const description = descriptionOverride || resolved.description;
    if (description) schema.description = description;

    if (resolved.minimum          !== undefined) schema.minimum          = resolved.minimum;
    if (resolved.maximum          !== undefined) schema.maximum          = resolved.maximum;
    if (resolved.exclusiveMinimum !== undefined) schema.exclusiveMinimum = resolved.exclusiveMinimum;
    if (resolved.exclusiveMaximum !== undefined) schema.exclusiveMaximum = resolved.exclusiveMaximum;
    if (resolved.multipleOf       !== undefined) schema.multipleOf       = resolved.multipleOf;
    if (resolved.minLength        !== undefined) schema.minLength        = resolved.minLength;
    if (resolved.maxLength        !== undefined) schema.maxLength        = resolved.maxLength;
    if (resolved.pattern          !== undefined) schema.pattern          = resolved.pattern;
    if (resolved.minItems         !== undefined) schema.minItems         = resolved.minItems;
    if (resolved.maxItems         !== undefined) schema.maxItems         = resolved.maxItems;
    if (resolved.uniqueItems      !== undefined) schema.uniqueItems      = resolved.uniqueItems;

    if (resolved.type === 'object' || resolved.properties) {
      schema.type = schema.type || 'object';
      if (resolved.properties) {
        schema.properties = {};
        for (const [childName, childDef] of Object.entries(resolved.properties)) {
          schema.properties[childName] = this._buildPropertySchema(childDef, swagger, undefined, childExpanding);
        }
      }
      if (resolved.required?.length) schema.required = resolved.required;
      if (resolved.additionalProperties !== undefined) {
        schema.additionalProperties =
          typeof resolved.additionalProperties === 'object'
            ? this._buildPropertySchema(resolved.additionalProperties, swagger, undefined, childExpanding)
            : resolved.additionalProperties;
      }
    }

    if (resolved.type === 'array' || resolved.items) {
      schema.type = schema.type || 'array';
      if (resolved.items) {
        schema.items = this._buildPropertySchema(resolved.items, swagger, undefined, childExpanding);
      }
    }

    for (const combiner of ['allOf', 'anyOf', 'oneOf']) {
      if (resolved[combiner]) {
        schema[combiner] = resolved[combiner].map(s =>
          this._buildPropertySchema(s, swagger, undefined, childExpanding)
        );
      }
    }

    if (!schema.type && !schema.allOf && !schema.anyOf && !schema.oneOf) {
      schema.type = 'string';
    }

    return schema;
  }

  _resolveRef(schema, swagger, visited = new Set()) {
    if (!schema?.$ref) return schema;
    if (visited.has(schema.$ref)) return { type: 'object' };

    visited.add(schema.$ref);

    const defName  = schema.$ref.split('/').pop();
    const resolved =
      swagger.definitions?.[defName] ||
      swagger.components?.schemas?.[defName];

    if (!resolved) return schema;

    return resolved.$ref
      ? this._resolveRef(resolved, swagger, visited)
      : resolved;
  }

  _assertCompiled() {
    if (!this._compiled) {
      throw new Error('[Transformers] compile() must be called before using this method.');
    }
  }
};