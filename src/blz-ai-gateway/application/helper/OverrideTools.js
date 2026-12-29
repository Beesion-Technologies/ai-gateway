// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * OverrideTools — merges override configs into MCP tool definitions.
 *
 * Only tools listed in the overrides array are modified.
 * Only properties explicitly declared in an override entry are replaced —
 * everything else is preserved from the original tool definition.
 * Originals are never mutated (deep-clone via JSON parse/stringify).
 *
 * Override entries are matched by tool name via the `id` field.
 *
 * Supported override fields per tool:
 *   description  — replaces the top-level tool description
 *   inputSchema  — merged recursively (description, properties, items)
 *   outputSchema — merged recursively (description, properties, items)
 */
module.exports = class OverrideTools {

    /**
     * Applies overrides to an array of tool definitions.
     * Tools not listed in overrides are returned as-is.
     *
     * @param {object[]} tools     - Original array of tool definitions.
     * @param {object[]} overrides - Override entries. Each entry must have an `id` matching a tool name.
     * @returns {object[]}         - New array with overrides applied. Originals are not mutated.
     */
    apply(tools, overrides) {
        return tools.map((tool) => {
            const override = overrides.find(p => p.id === tool.name);
            if (!override) return tool;

            const merged = JSON.parse(JSON.stringify(tool));

            if (override.description !== undefined) {
                merged.description = override.description;
            }

            if (override.inputSchema) {
                merged.inputSchema = this.mergeSchema(merged.inputSchema, override.inputSchema);
            }

            if (override.outputSchema) {
                merged.outputSchema = this.mergeSchema(merged.outputSchema ?? {}, override.outputSchema);
            }

            return merged;
        });
    }

    /**
     * Recursively merges an override schema fragment into a base schema.
     *
     * Merges:
     *   description — replaced when present in override
     *   properties  — merged recursively per property via mergeProperty()
     *
     * All other keys on the base schema are preserved unchanged.
     *
     * @param {object} base     - Original schema object.
     * @param {object} override - Override fragment.
     * @returns {object}        - Merged schema. Base is not mutated.
     */
    mergeSchema(base, override) {
        const result = { ...base };

        if (override.description !== undefined) {
            result.description = override.description;
        }

        if (override.properties) {
            result.properties = { ...base.properties };
            for (const [propName, propOverride] of Object.entries(override.properties)) {
                const baseProp = result.properties[propName] ?? {};
                result.properties[propName] = this.mergeProperty(baseProp, propOverride);
            }
        }

        return result;
    }

    /**
     * Merges a single property override into its base definition.
     *
     * Handles:
     *   description — replaced when present in override
     *   properties  — recurses into nested object properties
     *   items       — recurses into array item definitions
     *
     * @param {object} base     - Original property definition.
     * @param {object} override - Override fragment for this property.
     * @returns {object}        - Merged property definition. Base is not mutated.
     */
    mergeProperty(base, override) {
        const result = { ...base };

        if (override.description !== undefined) {
            result.description = override.description;
        }

        if (override.properties) {
            result.properties = { ...(base.properties ?? {}) };
            for (const [key, val] of Object.entries(override.properties)) {
                result.properties[key] = this.mergeProperty(result.properties[key] ?? {}, val);
            }
        }

        if (override.items) {
            result.items = this.mergeProperty(base.items ?? {}, override.items);
        }

        return result;
    }
};