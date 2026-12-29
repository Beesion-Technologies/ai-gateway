# Changelog

All notable changes to `@beesionllc/ai` are documented in this file. Versions follow
[Semantic Versioning](https://semver.org/).

## 2.0.0 (unreleased)

First public release, based on `@beesion/ai` 1.6.0.

### Breaking changes

- The package is now `@beesionllc/ai`, published on npmjs.org.
- Node.js 22 or later is required.

### Changed

- The license is now Apache-2.0.
- Test files are no longer part of the package.

### Migrating from @beesion/ai

The API, the configuration and the commands are the same.

1. Replace the dependency:

   ```sh
   npm uninstall @beesion/ai
   npm install @beesionllc/ai
   ```

2. Replace `require('@beesion/ai')` with `require('@beesionllc/ai')` in your code.
