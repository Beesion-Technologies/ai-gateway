// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * AgentExecutionHelper — execution utilities for agent implementations.
 *
 * Provides the building blocks that any agent execution loop needs before
 * and during an LLM turn:
 *
 *   - Tool schema assembly  (buildMcpTools, buildA2aTools)
 *   - Message normalization (normalizeMessage)
 *   - Prompt formatting     (formatSkills)
 *
 * Receives an AiGateway instance and calls its public API exclusively —
 * it has no direct dependency on McpGateway, AgentGateway, or
 * AuthorizationService. This keeps the helper decoupled from infrastructure
 * and testable with a simple gateway mock.
 *
 * Instantiated and used independently of AiGateway — pass the gateway
 * instance at construction time and use the helper directly in any agent
 * implementation:
 *
 *   const helper = new AiExecutionService({ aiGateway: gateway });
 *   helper.buildMcpTools(toolsName)
 *   helper.buildA2aTools(skills)
 *   helper.normalizeMessage(message)
 *   helper.formatSkills(skills)
 */
module.exports = class AiExecutionService {

    /**
     * @param {object} opts
     * @param {object} opts.aiGateway - AiGateway instance. The helper calls only its
     *                                public API (mcpGetTool, a2aGetCard,
     *                                a2aIsToolAllowed, a2aIsSkillAllowed), so any
     *                                object that satisfies that interface can be
     *                                passed here — useful for testing.
     */
    constructor({ aiGateway }) {
        this._gateway = aiGateway;
    }

    // ─── Tool schema builders ─────────────────────────────────────────────────

    /**
     * Builds MCP tool definitions in OpenAI function format, filtered by role.
     *
     * Iterates the provided tool names, skips any not permitted for the given
     * role, fetches each tool's schema from McpRepository, and wraps it in an
     * OpenAI function definition. Tool names are prefixed (default 'mcp__') so
     * the execution loop can distinguish them from A2A tools when dispatching
     * tool_use responses from the LLM.
     *
     * Called before the first LLM turn to assemble the `tools` array for the
     * request payload.
     *
     * @param {string[]} toolsName        - Tool names from the agent/skill config,
     *                                      as stored in McpRepository (with any
     *                                      connection prefix already applied,
     *                                      e.g. 'billing__getInvoice'). Tools not
     *                                      permitted for the caller are silently
     *                                      excluded — authorization is resolved by
     *                                      the gateway from the authenticated
     *                                      session, not passed in here.
     * @param {string}   [prefix='mcp__'] - Namespace prefix applied to every tool
     *                                      name in the output. Must match the prefix
     *                                      the execution loop checks when routing
     *                                      tool_use responses.
     * @param {object}   [rolesMetadata]  - { roles, username } to authorize against
     *                                      instead of the connection's own identity —
     *                                      e.g. an AgentServer relaying a task must
     *                                      build the tool list using the task's
     *                                      origin roles, not its own service roles.
     *                                      Only honored server-side for trusted
     *                                      service connections..
     * @returns {Promise<object[]>} Tool definitions in OpenAI function format.
     *                              Each entry: { type: 'function', function: { name, description, parameters } }.
     *                              Returns an empty array if no tools pass the
     *                              authorization check.
     */
    async buildMcpTools(toolsName, prefix = 'mcp__', rolesMetadata) {
        const list = [];
        for (const toolName of toolsName) {
            if (await this._gateway.a2aIsToolAllowed(toolName, rolesMetadata)) {
                // As the task's caller sees it (tool transformation pinned in rolesMetadata, or its
                // Tenant's): renamed, reshaped, or null when hidden. Older gateways: the registered one.
                const tool = typeof this._gateway.a2aGetTool === 'function'
                    ? await this._gateway.a2aGetTool(toolName, rolesMetadata)
                    : await this._gateway.mcpGetTool(toolName);
                // Authorization is RBAC-only (pattern match against role/permission
                // docs) and has no coupling to McpRepository — a role can grant a
                // tool name that isn't actually registered (e.g. the connection's
                // REST service was never registered on that side). Skip silently,
                // consistent with this method's own contract (see @returns above)
                // and the equivalent `if (!card) continue` guard in buildA2aTools().
                if (!tool) continue;
                list.push({
                    type: 'function',
                    function: {
                        name: `${prefix}${tool.name}`,
                        description: tool.description,
                        parameters: tool.inputSchema
                    }
                });
            }
        }
        return list;
    }

    /**
     * Builds A2A delegation tool definitions in OpenAI function format, filtered
     * by role.
     *
     * For each skill identifier, checks authorization, resolves the owning agent's
     * AgentCard, and assembles a tool definition whose description is derived from
     * the skill's metadata (description, inputModes, outputModes, examples).
     *
     * Tool names follow the convention: '{prefix}{agentName}__{skillName}'
     * (default prefix 'a2a__'), e.g. 'a2a__summarizerAgent__summarize'.
     * This naming is what the execution loop matches against when the LLM returns
     * a tool_use response, routing it to the delegation path instead of the MCP
     * tool path.
     *
     * Skills whose AgentCard is missing or whose role is not authorized are
     * silently excluded — the caller receives a reduced tool list rather than an
     * error. The single required parameter for every A2A tool is `task` (string),
     * which the LLM fills with the natural-language instruction for the sub-agent.
     *
     * Called before the first LLM turn alongside buildMcpTools() to assemble the
     * complete `tools` array.
     *
     * @param {string[]} skills           - Delegated skill identifiers in the format
     *                                      '{agentName}__{skillId}', as configured in
     *                                      the parent agent's skill definition.
     *                                      e.g. ['summarizerAgent__summarize',
     *                                            'translatorAgent__translate']
     *                                      Skills not permitted for the caller are
     *                                      silently excluded — authorization is
     *                                      resolved by the gateway from the
     *                                      authenticated session, not passed in here.
     * @param {string}   [prefix='a2a__'] - Namespace prefix applied to every tool
     *                                      name in the output. Must match the prefix
     *                                      the execution loop checks when routing
     *                                      tool_use responses to delegation.
     * @param {object}   [rolesMetadata]  - { roles, username } to authorize against
     *                                      instead of the connection's own identity —
     *                                      see buildMcpTools().
     * @returns {Promise<object[]>} Tool definitions in OpenAI function format.
     *                              Each entry: { type: 'function', function: { name, description, parameters } }.
     *                              Returns an empty array if no skills pass the
     *                              authorization check or resolve to a valid card.
     */
    async buildA2aTools(skills, prefix = 'a2a__', rolesMetadata) {
        const list = [];

        const parseSkill = (s) => {
            const idx = s.indexOf('__');
            return { agentName: s.slice(0, idx), skillName: s.slice(idx + 2) };
        };

        const agents = [...new Set(skills.map(s => parseSkill(s).agentName))];

        for (const agentName of agents) {
            const agentSkills = skills
                .filter(s => parseSkill(s).agentName === agentName)
                .map(s => parseSkill(s).skillName);
            const allowedSkills = [];

            for (const skillName of agentSkills) {
                if (await this._gateway.a2aIsSkillAllowed(`${agentName}__${skillName}`, rolesMetadata)) {
                    allowedSkills.push(skillName);
                }
            }
            if (allowedSkills.length === 0) continue;

            const card = await this._gateway.a2aGetCard(agentName);
            if (!card) continue;

            for (const skillName of allowedSkills) {
                const fullSkillId = `${agentName}__${skillName}`;
                const skillDef = card.skills?.find(s => s.id === fullSkillId || s.id === skillName);
                if (!skillDef) continue;

                const inputModes = skillDef.inputModes?.join(', ') || card.defaultInputModes?.join(', ') || 'text';
                const outputModes = skillDef.outputModes?.join(', ') || card.defaultOutputModes?.join(', ') || 'text';

                const descriptionParts = [
                    skillDef.description || `${agentName} — ${skillName}`,
                    `Accepts: ${inputModes}.`,
                    `Returns: ${outputModes}.`
                ];
                if (skillDef.examples?.length) {
                    descriptionParts.push(`Examples: ${skillDef.examples.join(' | ')}`);
                }

                list.push({
                    type: 'function',
                    function: {
                        name: `${prefix}${fullSkillId}`,
                        description: descriptionParts.join(' '),
                        parameters: {
                            type: 'object',
                            properties: {
                                task: {
                                    type: 'string',
                                    description: `Instruction for the "${skillDef.name || skillName}" skill of agent "${card.name || agentName}". Be specific and include all relevant context.`
                                }
                            },
                            required: ['task']
                        }
                    }
                });
            }
        }

        return list;
    }

    // ─── Message normalization ────────────────────────────────────────────────

    /**
     * Converts an A2A message (parts-based) into an OpenAI-format user message.
     *
     * Handles three part types:
     *   - text        → becomes the instruction string.
     *   - data        → key/value pairs flattened into the instruction as a
     *                   labeled INPUT block appended after the text.
     *   - image/file  → produces a content array instead of a plain string, with
     *                   the instruction as the first text element followed by the
     *                   binary parts, normalized to the OpenAI-style block shape
     *                   (see _toContentBlock) that LlmProvider treats as canonical.
     *
     * A2A metadata (role, username, skill, etc.) is preserved on the returned
     * message object for downstream authorization use. It is never forwarded to
     * the LLM — the execution loop strips it before building the messages array.
     *
     * Before (A2A):
     *   parts: [
     *     { type: 'text', text: 'Find debtor' },
     *     { type: 'data', data: { referenceNumber: '123' } }
     *   ]
     *
     * After (OpenAI user message):
     *   { role: 'user', content: "Find debtor\n\nINPUT:\n  referenceNumber: 123", metadata: {...} }
     *
     * @param {object} message       - A2A message object.
     * @param {Array}  message.parts - Parts array. If absent or not an array,
     *                                 falls back to message.content (passthrough).
     * @returns {{ role: 'user', content: string|Array, metadata: object }}
     */
    normalizeMessage(message) {
        if (!Array.isArray(message?.parts)) {
            return { role: 'user', content: message?.content || '', metadata: message?.metadata };
        }

        const textPart = message.parts.find(p => p.type === 'text');
        const dataParts = message.parts.filter(p => p.type === 'data');
        const binaryParts = message.parts.filter(p => p.type === 'image' || p.type === 'file');

        const data = dataParts.reduce((acc, p) => Object.assign(acc, p.data), {});
        const hasData = Object.keys(data).length > 0;

        let instruction = (textPart && textPart.text) ? textPart.text.trim() : '';

        if (hasData) {
            const lines = Object.keys(data).map(k => {
                const v = data[k];
                return '  ' + k + ': ' + (typeof v === 'object' ? JSON.stringify(v) : v);
            });
            instruction = instruction
                ? instruction + '\n\nINPUT:\n' + lines.join('\n')
                : 'INPUT:\n' + lines.join('\n');
        }

        // Binary parts → content array; text-only → plain string.
        const content = binaryParts.length > 0
            ? [{ type: 'text', text: instruction }, ...binaryParts.flatMap(p => this._toContentBlock(p))]
            : instruction;

        return {
            role: 'user',
            content,
            metadata: message.metadata  // A2A metadata — informational, not sent to the LLM.
        };
    }

    /**
     * Normalizes one A2A binary part into the OpenAI-style content block that
     * LlmProvider and its adapters treat as canonical. Dispatches on media_type
     * rather than the A2A `type` discriminator ('image' | 'file'), since a 'file'
     * part can carry anything from a PDF to a Markdown-converted .docx — the wire
     * shape that matters downstream is the MIME type, not how the client labeled it.
     *
     *   image/*         → { type: 'image_url', image_url: { url: 'data:<mime>;base64,<data>' } }
     *                     True multimodal vision input.
     *   text/* (md/plain — e.g. a .docx already converted upstream, or a .md as-is)
     *                   → inlined as a plain { type: 'text' } block. Every provider
     *                     already accepts plain text natively, so there is nothing
     *                     for an adapter to translate — and no LLM API accepts a
     *                     native .docx block anyway.
     *   anything else   → { type: 'file', file: { filename, file_data: 'data:<mime>;base64,<data>' } }
     *                     (PDF and other binary documents.) OpenAI-format file input —
     *                     Claude/Gemini adapters translate this into their own
     *                     native document block; OpenAI/self-hosted pass it through.
     *
     * @param {object} part             - A2A binary part.
     * @param {string} part.raw         - Base64-encoded file content.
     * @param {string} [part.media_type] - MIME type. Defaults to 'application/octet-stream'.
     * @param {string} [part.filename]  - Original filename, used for file blocks and text labels.
     * @returns {object[]} One normalized content block.
     */
    _toContentBlock(part) {
        const mediaType = part.media_type || 'application/octet-stream';
        const dataUrl    = `data:${mediaType};base64,${part.raw}`;

        if (mediaType.startsWith('image/')) {
            return [{ type: 'image_url', image_url: { url: dataUrl } }];
        }

        if (mediaType.startsWith('text/')) {
            const text  = Buffer.from(part.raw, 'base64').toString('utf-8');
            const label = part.filename ? `--- ${part.filename} ---\n` : '';
            return [{ type: 'text', text: `\n\n${label}${text}` }];
        }

        return [{ type: 'file', file: { filename: part.filename || 'document', file_data: dataUrl } }];
    }

    // ─── Prompt formatters ────────────────────────────────────────────────────

    /**
     * Serializes a list of skill definitions into a bullet-list string for
     * inclusion in an agent system prompt.
     *
     * Each line follows the format:
     *   - {id}: {description}[ Tools: tool1, tool2]
     *
     * The `tools` suffix is omitted when the skill has no tools configured.
     * Returns the string 'None' when the skills array is empty or nullish,
     * so the caller can embed the result directly in the prompt without a
     * conditional check.
     *
     * @param {object[]} skills               - Skill definitions from the agent card.
     * @param {string}   skills[].id          - Skill identifier. Required.
     * @param {string}   skills[].description - Human-readable description surfaced
     *                                          to the LLM. Required.
     * @param {string[]} [skills[].tools]     - Optional list of tool names. Appended
     *                                          to the description line when present.
     * @returns {string} Formatted bullet list, or 'None' if skills is empty.
     * @throws {Error} If any skill entry is missing `id` or `description`.
     */
    formatSkills(skills) {
        if (!skills?.length) return 'None';
        return skills.map(s => {
            if (!s.id) throw new Error(`Skill missing "id": ${JSON.stringify(s)}`);
            if (!s.description) throw new Error(`Skill missing "description": ${JSON.stringify(s)}`);
            const tools = s.tools?.length ? ` Tools: ${s.tools.join(', ')}` : '';
            return `- ${s.id}: ${s.description}${tools}`;
        }).join('\n');
    }

    /**
     * Normalizes MCP tool content to a plain string for inclusion in the
     * OpenAI tool result message.
     *
     * @param {string|Array|object} content - Raw MCP content.
     * @returns {string}
     */
    normalizeMcpContent(content) {
        if (typeof content === 'string') return content;
        if (Array.isArray(content) && content.length === 1 && content[0].type === 'text') {
            return content[0].text;
        }
        return typeof content === 'object' ? JSON.stringify(content) : String(content);
    }

    /**
     * Normalizes MCP tool content to a plain string for inclusion in the
     * OpenAI tool result message.
     *
     * @param {string|Array|object} content - Raw MCP content.
     * @returns {string}
     */
    normalizeMcpContent(content) {
        if (typeof content === 'string') return content;
        if (Array.isArray(content) && content.length === 1 && content[0].type === 'text') {
            return content[0].text;
        }
        return typeof content === 'object' ? JSON.stringify(content) : String(content);
    }

    async a2aSend(taskId, request, opts = {}, metadata) {
        return this._gateway.a2aSend(taskId, request, opts, metadata);
    }

    /**
     * @param {object} opts
     * @param {object} [opts.metadata] - Parent task's metadata ({ roles, username, ... }) —
     *                                   also forwarded as the roles override for this call,
     *                                   so the sub-agent's own connection (if remote) can
     *                                   authorize against the task's origin roles instead of
     *                                   its own service identity.
     */
    async a2aDelegateTask(opts) {
        return this._gateway.a2aDelegateTask(opts, opts?.metadata);
    }

    async a2aCallTool(taskId, toolName, args = {}, metadata) {
        return this._gateway.a2aCallTool(taskId, toolName, args, metadata);
    }

    async mcpCallTool(toolName, input, metadata) {
        return this._gateway.mcpCallTool(toolName, input, metadata);
    }

    async a2aGetCard(agentName) {
        return this._gateway.a2aGetCard(agentName);
    }

    async a2aWelcome(agentName, skill, data = {}) {
        return this._gateway.a2aWelcome(agentName, skill, data);
    }

    async a2aSendTask(agentName, payload) {
        return this._gateway.a2aSendTask(agentName, payload);
    }

    async a2aGetTask(agentName, taskId) {
        return this._gateway.a2aGetTask(agentName, taskId);
    }

    async a2aGetTrace(taskId) {
        return this._gateway.a2aGetTrace(taskId);
    }

    async a2aDeleteTrace(taskId) {
        return this._gateway.a2aDeleteTrace(taskId);
    }

    async llmCall(request) {
        return this._gateway.llmCall(request);
    }
};