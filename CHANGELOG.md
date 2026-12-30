# Changelog

All notable changes to `@beesionllc/ai-gateway` are documented in this file. Versions follow
[Semantic Versioning](https://semver.org/).

## 2.0.0 (unreleased)

First public release, based on `@beesion/ai` 1.6.0.

### Breaking changes

- The package is now `@beesionllc/ai-gateway`, published on npmjs.org.
- It needs `@beesionllc/commons` 6 instead of `@blazedpath/commons`. Read the breaking changes in its changelog: for
  example, Redis connections with TLS now verify the certificate of the server.
- Node.js 24.15 or later is required.

### Added

- A personal API key can get only some of its owner's roles: `scopes.roles` when it is created. Without the list, it gets
  all of them. `GET /me/apikeys` also returns the roles that a new key may get.

### Changed

- The messages that were in Spanish are now in English: requests and responses blocked by the data protection, the results
  of its test cases and those of the tool transformations, and the reasons of a suggested version. The error codes are the
  same: check `code`, not the text.
- The license is now Apache-2.0.
- Test files are no longer part of the package.
- Updated to versions without known vulnerabilities: `@azure/msal-node` 7 and OpenTelemetry (SDK 3). The telemetry has
  three new resource attributes: `os.type`, `os.version` and `service.instance.id`.

### Migrating from @beesion/ai

The API, the configuration and the commands are the same.

1. Replace the dependencies:

   ```sh
   npm uninstall @beesion/ai @blazedpath/commons
   npm install @beesionllc/ai-gateway @beesionllc/commons
   ```

2. In your code, replace `@beesion/ai` with `@beesionllc/ai-gateway` and `@blazedpath/commons` with `@beesionllc/commons`.
