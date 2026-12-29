// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * ToolMappings — the declarative mapping engine shared by the two places that transform MCP
 * tools: blz-mcp-restserver's Transformers (Swagger operation → tool, per service) and the
 * gateway's ToolTransformationRuntime (tool → tool, per Tenant).
 *
 * One syntax for both: JSONata expressions for request / response / error mappings, and the
 * same inline-schema shape for fields the YAML defines itself.
 *
 * jsonata is loaded on first use, so a process that never declares a mapping never loads it.
 * `options` are jsonata's own evaluation guardrails ({ timeout, stack, sequence }): a mapping
 * that loops or recurses too deep fails instead of blocking the event loop. Transformers
 * compiles without them (its behavior is unchanged); the gateway always passes them.
 */

const jsonata = (expr, options) => require('jsonata')(expr, options);

/** Compiles one JSONata expression. A non-string (an object written in YAML) is compiled as its JSON. */
function compileExpression(expr, options) {
  return jsonata(typeof expr === 'string' ? expr : JSON.stringify(expr), options);
}

/**
 * Compiles a request mapping into executable JSONata expressions, or null when there is none.
 *
 * Input shape:
 *   headers: { X-QueryString: "<jsonata expr>" }
 *   query:   { paramName: "<jsonata expr>" }
 *   body:    "<jsonata expr>"
 *
 * Output shape: same structure with compiled expressions.
 */
function compileRequestMapping(requestMapping, options) {
  if (!requestMapping) return null;

  const compiled = {};

  if (requestMapping.headers) {
    compiled.headers = {};
    for (const [name, expr] of Object.entries(requestMapping.headers)) {
      compiled.headers[name] = jsonata(expr, options);
    }
  }

  if (requestMapping.query) {
    compiled.query = {};
    for (const [name, expr] of Object.entries(requestMapping.query)) {
      compiled.query[name] = jsonata(expr, options);
    }
  }

  if (requestMapping.body) {
    compiled.body = compileExpression(requestMapping.body, options);
  }

  return compiled;
}

/**
 * Compiles a response mapping into an executable JSONata expression.
 * Returns null when there is none or when it is the identity "$".
 */
function compileResponseMapping(responseMapping, options) {
  if (!responseMapping) return null;
  if (responseMapping === '$') return null;  // identity — no-op
  return jsonata(responseMapping, options);
}

/**
 * Compiles an error mapping. Each key is an HTTP status code (the gateway also accepts
 * `default`); the value is either:
 *   - a plain object   → stored as-is, returned directly on match;
 *   - a JSONata string → compiled to an evaluator `(data) => Promise<result>`.
 *
 *   errorMapping:
 *     422:
 *       message: "Active arrangement already exists for this account."
 *       hint: "Call get_arrangements to check for active arrangements."
 *     404: "{ 'message': 'Account ' & id & ' not found.' }"
 *
 * Returns null when there is none.
 */
function compileErrorMapping(errorMapping, options) {
  if (!errorMapping || typeof errorMapping !== 'object') return null;

  const compiled = {};
  for (const [statusCode, value] of Object.entries(errorMapping)) {
    if (typeof value === 'string') {
      const expr = jsonata(value, options);
      compiled[statusCode] = (data) => expr.evaluate(data);
    } else {
      compiled[statusCode] = value;
    }
  }
  return compiled;
}

/**
 * Builds a JSON Schema object from an inline field definition written in the transform YAML
 * (a field with its own `properties` or `items`). Supports objects, arrays and any nesting.
 *
 *   fieldName:
 *     type: object
 *     description: "..."
 *     required: true          # whether the PARENT requires this field
 *     properties:
 *       childField:
 *         type: string
 *         required: true      # whether THIS object's required[] includes it
 *
 *   fieldName:
 *     type: array
 *     items:
 *       type: object
 *       properties: { … }
 *
 * `required: true` on a child marks it for the parent object's `required[]` — it is NOT a
 * JSON Schema keyword at the property level.
 */
function buildInlineSchema(fieldDef) {
  const schema = {
    type: fieldDef.type || 'object'
  };

  if (fieldDef.description) schema.description = fieldDef.description;
  if (fieldDef.format)      schema.format      = fieldDef.format;
  if (fieldDef.enum)        schema.enum        = fieldDef.enum;

  if (schema.type === 'array' && fieldDef.items) {
    schema.items = buildInlineSchema(fieldDef.items);
  }

  if (fieldDef.properties) {
    schema.type = schema.type || 'object';
    schema.properties = {};
    const requiredChildren = [];

    for (const [childName, childDef] of Object.entries(fieldDef.properties)) {
      if (childDef.properties || childDef.items) {
        schema.properties[childName] = buildInlineSchema(childDef);
      } else {
        const childSchema = { type: childDef.type || 'string' };
        if (childDef.description) childSchema.description = childDef.description;
        if (childDef.format)      childSchema.format      = childDef.format;
        if (childDef.enum)        childSchema.enum        = childDef.enum;
        schema.properties[childName] = childSchema;
      }

      if (childDef.required) requiredChildren.push(childName);
    }

    if (requiredChildren.length > 0) schema.required = requiredChildren;
  }

  return schema;
}

module.exports = {
  compileExpression,
  compileRequestMapping,
  compileResponseMapping,
  compileErrorMapping,
  buildInlineSchema,
};
