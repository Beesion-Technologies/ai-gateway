# Contributing to Beesion AI Gateway

Thanks for your interest in contributing! This guide explains how to propose changes and what we need from every contribution.

By participating in this project, you agree to follow our [Code of Conduct](CODE_OF_CONDUCT.md).

## Ways to contribute

- **Report a bug:** open an issue with steps to reproduce, the expected and actual behavior, and your version and environment.
- **Suggest a feature:** open an issue describing the problem you want to solve before you write code, so we can agree on the approach.
- **Improve documentation:** fixes to docs, examples and typos are always welcome.
- **Submit code:** see the workflow below.

**Security vulnerabilities must not be reported in public issues.** Follow [SECURITY.md](SECURITY.md) instead.

## Development setup

You need Node.js 22.22.2 or later (24.15 or later if you use Node.js 24).

```bash
git clone https://github.com/Beesion-Technologies/ai-gateway.git
cd ai-gateway
npm ci
npm test
npm run build
```

- `src/` holds the library, one folder per component, and `images/` the servers that run it in containers. Tests are
  `*.test.js` files next to the code. They need no network, database or API key.
- `npm run build` writes the published code and its type declarations to `dist/`.
- The dashboards in `deploy/observability/grafana/dashboards/` are generated, except the FinOps one: edit
  `build-dashboards.js` and run it.
- After changing the dependencies of the library or of an image, run `npm run images:lock`.
- CI also runs these checks:
  - `npm run deps:check`: every package used in `src/` is declared, and every declared one is used;
  - `npm run licenses:check`: every dependency has an allowed license;
  - `npm run pack:check`: the published package has what it needs and nothing else (after `npm run build`).
- Files over 1 MiB are not accepted. CI checks every commit of a pull request. To check before each commit, run
  `git config core.hooksPath .githooks` once in your clone.
- Use only synthetic data in tests and examples: never customer data, internal hosts or real credentials.

## Pull request workflow

1. For anything beyond a small fix, open or comment on an issue first so we can agree on the approach.
2. Fork the repository and create a branch from `main`.
3. Make your change, with tests for new behavior and bug fixes.
4. Make sure the test suite and license checks pass locally.
5. Sign off every commit (see the next section).
6. Open a pull request that describes what changed and why, and links the related issue.

A maintainer will review your pull request. We may ask for changes before merging. Small, focused pull requests get reviewed faster than large ones.

## Developer Certificate of Origin (DCO)

This project uses the [Developer Certificate of Origin 1.1](https://developercertificate.org/) (DCO). By signing off a commit, you certify that you wrote the contribution, or otherwise have the right to submit it under the project's open-source license, as described in the DCO.

Sign off by adding a `Signed-off-by` line to every commit message, using your real name and an email address you can be reached at:

```
Signed-off-by: Maria Silva <maria.silva@example.com>
```

Git adds this line automatically with the `-s` flag:

```bash
git commit -s -m "Add retry logic to provider router"
```

An automated check verifies every commit in a pull request. Pull requests with unsigned commits cannot be merged.

**Forgot to sign off?**

```bash
# Last commit only
git commit --amend --signoff --no-edit

# All commits on your branch
git rebase --signoff main

git push --force-with-lease
```

**Contributing on behalf of your employer?** Make sure your employer allows you to contribute this work under the Apache License 2.0. Many employers own the code their employees write, including code written outside working hours.

## Licensing of contributions

Beesion AI Gateway is licensed under the [Apache License 2.0](LICENSE). As stated in Section 5 of that license, any contribution you intentionally submit is provided under the Apache License 2.0, without additional terms.

### License headers

New source files should start with an SPDX header:

```
// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
```

Use the comment syntax of the file's language. Don't remove or change existing copyright or license notices.

### Third-party code and dependencies

Every new dependency, including transitive ones, must have a license compatible with Apache-2.0. The license check in CI enforces this.

| Status | Licenses |
|---|---|
| **Allowed** | Apache-2.0, MIT, MIT-0, ISC, BSD-2-Clause, BSD-3-Clause, 0BSD, BlueOak-1.0.0, UPL-1.0, Python-2.0, CC0-1.0, Unlicense |
| **Needs maintainer review** | MPL-2.0, EPL-2.0, LGPL (any version), CC-BY-4.0 (data or content only), any license not listed here |
| **Not allowed** | AGPL (any version), GPL (any version), SSPL, BUSL/BSL, Elastic License, Commons Clause, and any license restricting commercial use |

For dual-licensed dependencies (for example `MPL-2.0 OR Apache-2.0`), we use the most permissive option.

Don't copy code from other projects, Stack Overflow, or similar sources unless its license is in the **Allowed** list. If you do, keep its original copyright notice and mention the source in your pull request.

### AI-assisted contributions

You may use AI coding tools. If you do:

- you are responsible for the contribution, exactly as if you wrote it yourself, including its correctness and your DCO sign-off;
- review and understand all generated code before submitting it;
- make sure it doesn't reproduce code under an incompatible license;
- mention significant AI assistance in the pull request description.

## Commit messages

- Use the imperative mood in the subject line: "Add rate limiting", not "Added rate limiting".
- Keep the subject line under about 72 characters.
- Explain *why* in the body when it isn't obvious.
- Reference issues where relevant: `Fixes #123`.

## Questions

Open an issue. For anything else, contact info@beesion.com.
