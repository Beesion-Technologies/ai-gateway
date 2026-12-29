// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const fs = require('fs');
const yaml = require('js-yaml');

// One entry per absolute path — avoids re-reading/re-parsing the same YAML
// file on every `adapter.card` access (LlmProvider.listCards() touches every
// registered adapter's card on each call).
const _cache = new Map();

/**
 * Loads and parses a card YAML file, caching the result by absolute path.
 *
 * @param {string} absolutePath - Path to a `<Adapter>.card.yaml` file.
 * @returns {object|null} Parsed card, or null if the file doesn't exist.
 */
function loadCard(absolutePath) {
  if (_cache.has(absolutePath)) return _cache.get(absolutePath);

  const card = fs.existsSync(absolutePath)
    ? yaml.load(fs.readFileSync(absolutePath, 'utf8'))
    : null;

  _cache.set(absolutePath, card);
  return card;
}

module.exports = { loadCard };
