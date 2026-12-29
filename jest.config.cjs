// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
module.exports = {
    testEnvironment: 'node',
    roots: ['<rootDir>/src', '<rootDir>/images'],
    testMatch: ['**/*.test.js'],
    testPathIgnorePatterns: ['/node_modules/', '/dist/'],
};
