// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * MCP endpoint of a server, from the `url` (and optional `pathPrefix`) of its connection.
 *
 * MCP servers publish their full endpoint ("https://host/mcp") while a connection holds the
 * base URL ("https://host"): both forms are accepted, so pasting the published one does not
 * end up calling "/mcp/mcp".
 *
 * @param {string} url
 * @param {string} [pathPrefix='']
 * @returns {string}
 */
module.exports = function mcpEndpoint(url, pathPrefix = '') {
    const base = (url || '').trim().replace(/\/+$/, '');
    const prefix = (pathPrefix || '').replace(/\/+$/, '');
    if (!prefix && /\/mcp$/.test(base)) return base;
    return `${base}${prefix}/mcp`;
};
