// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * IStateRepository — persistence interface for StateService.
 *
 * Implementations must provide get, set, and delete operations
 * keyed by a string id. Values are plain objects (already serialized
 * by StateService before being passed in).
 */
module.exports = class IStateRepository {

  /**
   * Retrieves the state document for the given id.
   * Returns null if not found.
   *
   * @param {string} id
   * @returns {Promise<object|null>}
   */
  async get(id) {
    throw new Error('IStateRepository.get() not implemented');
  }

  /**
   * Persists the state document for the given id.
   *
   * @param {string} id
   * @param {object} state
   * @param {number} ttl   - TTL in seconds (adapters may ignore if unsupported)
   * @returns {Promise<void>}
   */
  async set(id, state, ttl) {
    throw new Error('IStateRepository.set() not implemented');
  }

  /**
   * Deletes the state document for the given id.
   *
   * @param {string} id
   * @returns {Promise<void>}
   */
  async delete(id) {
    throw new Error('IStateRepository.delete() not implemented');
  }
};