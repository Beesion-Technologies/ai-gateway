// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * MessageTextWalker — finds the inspectable strings of an OpenAI-format LLM
 * request / normalized LLM response, on a deep clone, as "slots" that can be
 * read (slot.text) and rewritten (slot.set(newText)).
 *
 * Never mutates the caller's object: AgentServer reuses its `messages` array
 * across turns, and writing substitutes into it would leak them into its
 * own conversation history.
 *
 * Request — per message whose role is in inspect.roles:
 *   - content string, and { type: 'text' } blocks of a content array
 *   - assistant tool_calls[].function.arguments (JSON string → its string
 *     values; treated as plain text if it isn't valid JSON) when
 *     inspect.toolCallArguments is true
 *   Non-text content blocks (image, file, …) are counted as `unsupported`.
 *
 * Response — message string, and string values of toolCalls[].input.
 */
module.exports = class MessageTextWalker {

    /**
     * @param {object} request
     * @param {{ roles: string[], toolCallArguments: boolean }} inspect
     * @returns {{ clone: object, slots: Array<{ text: string, set: Function }>, unsupported: number }}
     */
    static fromRequest(request, inspect) {
        const clone = structuredClone(request);
        const slots = [];
        let unsupported = 0;

        for (const message of clone.messages ?? []) {
            if (!inspect.roles.includes(message.role)) continue;

            if (typeof message.content === 'string') {
                slots.push(MessageTextWalker._slot(message, 'content'));
            } else if (Array.isArray(message.content)) {
                for (const block of message.content) {
                    if (block?.type === 'text' && typeof block.text === 'string') slots.push(MessageTextWalker._slot(block, 'text'));
                    else unsupported++;
                }
            }

            if (inspect.toolCallArguments && Array.isArray(message.tool_calls)) {
                for (const call of message.tool_calls) {
                    if (call?.function && typeof call.function.arguments === 'string') {
                        slots.push(...MessageTextWalker._jsonStringSlots(call.function, 'arguments'));
                    }
                }
            }
        }
        return { clone, slots, unsupported };
    }

    /**
     * @param {object} response - Normalized LlmProvider response.
     * @returns {{ clone: object, slots: Array<{ text: string, set: Function }> }}
     */
    static fromResponse(response) {
        const clone = structuredClone(response);
        const slots = [];
        if (typeof clone.message === 'string') slots.push(MessageTextWalker._slot(clone, 'message'));
        for (const call of clone.toolCalls ?? []) {
            if (call?.input && typeof call.input === 'object') slots.push(...MessageTextWalker._objectSlots(call.input));
        }
        return { clone, slots };
    }

    static _slot(holder, key) {
        return { text: holder[key], set: (v) => { holder[key] = v; } };
    }

    /** Recursively collects the string VALUES (never keys) of an object/array. */
    static _objectSlots(node) {
        const slots = [];
        const visit = (holder) => {
            for (const key of Object.keys(holder)) {
                const v = holder[key];
                if (typeof v === 'string') slots.push(MessageTextWalker._slot(holder, key));
                else if (v && typeof v === 'object') visit(v);
            }
        };
        visit(node);
        return slots;
    }

    /**
     * Slots over the string values inside a JSON-encoded string field. Writes
     * re-serialize the whole JSON so the field stays valid JSON.
     */
    static _jsonStringSlots(holder, key) {
        let parsed;
        try { parsed = JSON.parse(holder[key]); } catch { return [MessageTextWalker._slot(holder, key)]; }
        if (typeof parsed === 'string') {
            return [{ text: parsed, set: (v) => { holder[key] = JSON.stringify(v); } }];
        }
        if (!parsed || typeof parsed !== 'object') return [];
        return MessageTextWalker._objectSlots(parsed).map(slot => ({
            text: slot.text,
            set: (v) => { slot.set(v); holder[key] = JSON.stringify(parsed); },
        }));
    }
};
