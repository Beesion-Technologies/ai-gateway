// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
// @beesionllc/ai-gateway for this server: the package installed in the image (built from this repo's src/ by
// the Dockerfile) or, when run from a checkout (`node entrypoint.js`), the repo's own src/ — library changes show up on restart, with no build, publish
// or image. Its dependencies (and this server's: js-yaml, openai…) then come from the repo's
// root node_modules, so don't `npm install` in this folder.
try {
    module.exports = require('@beesionllc/ai-gateway');
} catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND' || !String(err.message).includes("'@beesionllc/ai-gateway'")) throw err;
    module.exports = require('../../src');
}
