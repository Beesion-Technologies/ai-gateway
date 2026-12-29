// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * ConversationWindow — the slice of a stored conversation that is sent back to the model.
 *
 * Fixes two defects of the memory this replaces (ai-gateway):
 *  - the window is the LAST `topK` messages, in chronological order (not the oldest ones);
 *  - an assistant `tool_calls` message is only kept with every `tool` reply it asked for, and a
 *    `tool` message only with its call — providers reject unpaired ones (400), and cutting the
 *    window can split a pair.
 */
module.exports = {

    /**
     * @param {object[]} messages - chronological, OpenAI format
     * @param {object} [opts]
     * @param {Iterable<string>} [opts.answeredAfter] - tool_call ids answered by the `tool` messages that
     *   come right after `messages` (the caller's new turn): a trailing call they answer is kept
     * @returns {object[]} the same messages without unpaired tool calls/results, not starting with one
     */
    sanitize(messages = [], { answeredAfter = [] } = {}) {
        const later = new Set(answeredAfter);
        const out = [];
        for (let i = 0; i < messages.length; i++) {
            const m = messages[i];
            if (!m || typeof m !== 'object') continue;
            if (m.role === 'tool') continue; // only kept together with its assistant message (below)
            if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
                const ids = new Set(m.tool_calls.map(tc => tc.id));
                const replies = [];
                let j = i + 1;
                while (j < messages.length && messages[j]?.role === 'tool') {
                    if (ids.has(messages[j].tool_call_id)) replies.push(messages[j]);
                    j++;
                }
                const answered = new Set(replies.map(r => r.tool_call_id));
                // The last call of the window may be answered by the new turn (agent loop: the client
                // sends only the tool results of the call the model made on the previous turn).
                if (j === messages.length) for (const id of later) answered.add(id);
                if ([...ids].every(id => answered.has(id))) {
                    out.push(m, ...replies);
                } else if (m.content) {
                    // Keep what the assistant said, without the calls nobody answered.
                    const { tool_calls, ...text } = m;
                    out.push(text);
                }
                i = j - 1;
                continue;
            }
            out.push(m);
        }
        return out;
    },

    /**
     * History + the caller's new messages, ready for the provider. The history is sanitized knowing
     * which calls the new turn answers; the new messages go as sent (they are the caller's).
     */
    join(history = [], fresh = []) {
        const answeredAfter = [];
        for (const m of fresh) {
            if (m?.role !== 'tool') break;
            if (m.tool_call_id) answeredAfter.push(m.tool_call_id);
        }
        return [...this.sanitize(history, { answeredAfter }), ...fresh];
    },

    /** The assistant message for a gateway response ({ message, toolCalls: [{ id, name, input }] }). */
    assistantMessage(response) {
        const msg = { role: 'assistant', content: response?.message ?? null };
        if (Array.isArray(response?.toolCalls) && response.toolCalls.length) {
            msg.tool_calls = response.toolCalls.map(tc => ({
                id: tc.id, type: 'function',
                function: { name: tc.name, arguments: typeof tc.input === 'string' ? tc.input : JSON.stringify(tc.input ?? {}) },
            }));
        }
        return msg;
    },
};
